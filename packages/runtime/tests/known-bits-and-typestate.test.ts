// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { NumericalInterval } from "../src/formal/abstract_interpretation/interval_domain.js";
import {
  KnownBitsDomain,
  KnownBitsEnv,
  KnownBitsValue,
} from "../src/formal/abstract_interpretation/known_bits_domain.js";
import { ReducedProductDomain, ReducedProductState } from "../src/formal/abstract_interpretation/reduced_product.js";
import {
  FILE_PROTOCOL,
  HEAP_LEAK_PROTOCOL,
  MUTEX_PROTOCOL,
  TypestateDomain,
  TypestateState,
} from "../src/formal/abstract_interpretation/typestate_domain.js";

describe("KnownBitsDomain & Modular Congruence Domain", () => {
  it("satisfies AbstractDomain lattice laws (reflexivity, antisymmetry, join/meet bounds, top/bottom)", () => {
    const domain = new KnownBitsDomain(32);
    const top = domain.top();
    const bot = domain.bottom();

    assert.strictEqual(domain.isTop(top), true);
    assert.strictEqual(domain.isBottom(bot), true);
    assert.strictEqual(domain.isLeq(bot, top), true);
    assert.strictEqual(domain.isLeq(top, bot), false);

    const a = domain.assignConst(top, "x", 0b1010n, 32);
    const b = domain.assignConst(top, "x", 0b1110n, 32);
    const c = domain.assignConst(top, "y", 4n, 32);

    // Reflexivity & top/bottom bounds
    assert.strictEqual(domain.isLeq(a, a), true);
    assert.strictEqual(domain.isLeq(bot, a), true);
    assert.strictEqual(domain.isLeq(a, top), true);

    // Join is least upper bound
    const abJoin = domain.join(a, b);
    assert.strictEqual(domain.isLeq(a, abJoin), true);
    assert.strictEqual(domain.isLeq(b, abJoin), true);
    assert.strictEqual(domain.equals(abJoin, domain.join(b, a)), true);
    assert.strictEqual(domain.equals(domain.join(a, top), top), true);
    assert.strictEqual(domain.equals(domain.join(a, bot), a), true);

    // Meet of disjoint constants collapses to bottom
    const abMeet = domain.meet(a, b);
    assert.strictEqual(domain.isBottom(abMeet), true);

    // Meet with compatible upper bound yields tighter state
    const acMeet = domain.meet(a, c);
    assert.strictEqual(domain.isBottom(acMeet), false);
    assert.strictEqual(domain.isLeq(acMeet, a), true);
    assert.strictEqual(domain.isLeq(acMeet, c), true);
    assert.strictEqual(domain.equals(domain.meet(a, top), a), true);
    assert.strictEqual(domain.isBottom(domain.meet(a, bot)), true);

    // Antisymmetry
    assert.strictEqual(domain.isLeq(a, abJoin), true);
    assert.strictEqual(domain.isLeq(abJoin, a), false);
    assert.strictEqual(domain.equals(domain.widen(a, b), abJoin), true);
    assert.strictEqual(domain.equals(domain.narrow(abJoin, a), a), true);
  });

  it("computes exact transfer functions for &, |, ^, ~, <<, >>, +, -", () => {
    const k6 = KnownBitsValue.const(0b0110n, 8);
    const k3 = KnownBitsValue.const(0b0011n, 8);
    const unknownLow2 = KnownBitsValue.fromBits(0b11111100n, 0n, 8); // 0b000000??
    const even8 = KnownBitsValue.fromBits(0b00000001n, 0n, 8); // bit 0 = 0

    // &
    assert.strictEqual(k6.and(k3).constantValue(), 0b0010n);
    assert.strictEqual(KnownBitsValue.top(8).and(KnownBitsValue.const(0x0fn, 8)).knownZero, 0xf0n);

    // |
    assert.strictEqual(k6.or(k3).constantValue(), 0b0111n);
    assert.strictEqual(even8.or(KnownBitsValue.const(1n, 8)).knownOne & 1n, 1n);

    // ^
    assert.strictEqual(k6.xor(k3).constantValue(), 0b0101n);
    assert.strictEqual(unknownLow2.xor(KnownBitsValue.const(0xffn, 8)).knownOne, 0b11111100n);

    // ~
    assert.strictEqual(k6.not().constantValue(), 0b11111001n);
    assert.strictEqual((even8.not().knownOne & 1n) === 1n, true);

    // <<
    assert.strictEqual(k3.shl(2).constantValue(), 0b1100n);
    const shlUnknown = KnownBitsValue.top(8).shl(3);
    assert.strictEqual(shlUnknown.knownZero, 0b00000111n);
    assert.strictEqual(shlUnknown.isAlignedTo(8), true);

    // >> (logical and arithmetic)
    const highConst = KnownBitsValue.const(0b10000100n, 8);
    assert.strictEqual(highConst.shr(2, false).constantValue(), 0b00100001n);
    assert.strictEqual(highConst.shr(2, true).constantValue(), 0b11100001n);
    const negUnknown = KnownBitsValue.fromBits(0n, 0x80n, 8);
    assert.strictEqual(negUnknown.ashr(2).knownOne & 0xe0n, 0xe0n);
    assert.strictEqual(negUnknown.lshr(2).knownZero & 0xc0n, 0xc0n);

    // + and -
    assert.strictEqual(k6.add(k3).constantValue(), 9n);
    assert.strictEqual(k6.sub(k3).constantValue(), 3n);

    const aligned4 = KnownBitsValue.fromBits(0b00000011n, 0n, 8);
    const plus4 = aligned4.add(KnownBitsValue.const(4n, 8));
    assert.strictEqual(plus4.isAlignedTo(4), true);
    const minus4 = aligned4.sub(KnownBitsValue.const(4n, 8));
    assert.strictEqual(minus4.isAlignedTo(4), true);
  });

  it("proves arr[x & 7] is bounded in [0, 7] and supports meetWithInterval reduction", () => {
    const domain = new KnownBitsDomain(32);
    let env = domain.top();
    env = domain.assignBinary(env, "idx", "&", "x", 7n);

    const idxVal = env.get("idx");
    const interval = idxVal.toNumericalInterval();
    assert.strictEqual(interval.low, 0);
    assert.strictEqual(interval.high, 7);

    // Further narrow with [3, 10] -> [3, 7], where bit 2 must now be 0 or 1? Wait: [3, 7] allows 3 (011) and 4 (100),
    // while [4, 7] forces bit 2 = 1!
    const narrowed47 = idxVal.meetWithInterval(new NumericalInterval(4, 10));
    assert.strictEqual(narrowed47.toNumericalInterval().low, 4);
    assert.strictEqual(narrowed47.toNumericalInterval().high, 7);
    assert.strictEqual((narrowed47.knownOne & 0b100n) === 0b100n, true);

    // Impossible interval for odd number
    const odd = KnownBitsValue.fromBits(0n, 1n, 8);
    assert.strictEqual(odd.meetWithInterval(new NumericalInterval(4, 4)).isBottom(), true);
  });

  it("proves impossible bitmask guard (flags & 0x04) == 0x02 is unreachable (bottom)", () => {
    const domain = new KnownBitsDomain(32);
    const env = domain.top();

    // Direct expression evaluation + constant equality check
    const maskedEnv = domain.assignBinary(env, "masked", "&", "flags", 0x04n);
    const maskedVal = maskedEnv.get("masked");
    assert.strictEqual(maskedVal.canEqualConst(0x02n), false);
    assert.strictEqual(maskedVal.meet(KnownBitsValue.const(0x02n, 32)).isBottom(), true);

    const guardEnv = domain.assumeEqualConst(maskedEnv, "masked", 0x02n);
    assert.strictEqual(domain.isBottom(guardEnv), true);

    // Direct bitmask guard refinement on `flags`
    const directGuard = domain.assumeBitmaskEqual(env, "flags", 0x04n, 0x02n);
    assert.strictEqual(domain.isBottom(directGuard), true);
  });

  it("proves 4-byte pointer alignment from (addr & 3) == 0 and preserves under +4 / << 2", () => {
    const domain = new KnownBitsDomain(64);
    let env: KnownBitsEnv = domain.top();

    assert.strictEqual(env.get("addr").isAlignedTo(4), false);

    env = domain.assumeBitmaskEqual(env, "addr", 3n, 0n);
    assert.strictEqual(domain.isBottom(env), false);
    assert.strictEqual(env.get("addr").isAlignedTo(4), true);
    assert.strictEqual(env.get("addr").isAlignedTo(2), true);
    assert.strictEqual(env.get("addr").isAlignedTo(8), false);
    assert.strictEqual(env.get("addr").congruence?.modulus, 4n);
    assert.strictEqual(env.get("addr").congruence?.remainder, 0n);

    // Shifting left by 2 or adding 8 preserves 4-byte alignment
    env = domain.assignBinary(env, "addr_next", "+", "addr", 8n);
    assert.strictEqual(env.get("addr_next").isAlignedTo(4), true);

    env = domain.assignBinary(env, "scaled", "<<", "idx", 2n);
    assert.strictEqual(env.get("scaled").isAlignedTo(4), true);
  });
});

describe("TypestateDomain & Built-in Resource Protocols", () => {
  it("satisfies AbstractDomain lattice laws on TypestateState", () => {
    const domain = new TypestateDomain();
    const top = domain.top();
    const bot = domain.bottom();

    assert.strictEqual(domain.isTop(top), true);
    assert.strictEqual(domain.isBottom(bot), true);
    assert.strictEqual(domain.equals(top, TypestateState.top()), true);
    assert.strictEqual(domain.equals(bot, TypestateState.bottom()), true);
    assert.strictEqual(domain.isLeq(bot, top), true);
    assert.strictEqual(domain.isLeq(top, bot), false);

    const sRead: TypestateState = domain.empty().withResource("fp", FILE_PROTOCOL, ["open_read"]);
    const sWrite: TypestateState = domain.empty().withResource("fp", FILE_PROTOCOL, ["open_write"]);

    assert.strictEqual(domain.isLeq(sRead, sRead), true);
    assert.strictEqual(domain.isLeq(bot, sRead), true);
    assert.strictEqual(domain.isLeq(sRead, top), true);

    const joined = domain.join(sRead, sWrite);
    assert.strictEqual(domain.isLeq(sRead, joined), true);
    assert.strictEqual(domain.isLeq(sWrite, joined), true);
    assert.strictEqual(domain.equals(joined, domain.join(sWrite, sRead)), true);
    assert.strictEqual(domain.equals(domain.join(sRead, top), top), true);
    assert.strictEqual(domain.equals(domain.join(sRead, bot), sRead), true);

    // Meet of incompatible states is bottom
    const metDisjoint = domain.meet(sRead, sWrite);
    assert.strictEqual(domain.isBottom(metDisjoint), true);

    // Meet of joined with sRead recovers sRead
    const metBack = domain.meet(joined, sRead);
    assert.strictEqual(domain.equals(metBack, sRead), true);
    assert.strictEqual(domain.equals(domain.meet(sRead, top), sRead), true);
    assert.strictEqual(domain.isBottom(domain.meet(sRead, bot)), true);
  });

  it("enforces FILE_PROTOCOL (MISRA 22.1–22.10): leaks, fclose(NULL), double fclose, and read-on-write-only", () => {
    const domain = new TypestateDomain();
    const s0 = domain.initResource(domain.empty(), "fp", FILE_PROTOCOL);

    // 1. Clean open -> read -> close produces zero violations and clean exit
    const rOpen = domain.transition(s0, "fp", FILE_PROTOCOL, "fopen_r");
    assert.strictEqual(rOpen.violations.length, 0);
    const rRead = domain.transition(rOpen.state, "fp", FILE_PROTOCOL, "fread");
    assert.strictEqual(rRead.violations.length, 0);
    const rClose = domain.transition(rRead.state, "fp", FILE_PROTOCOL, "fclose");
    assert.strictEqual(rClose.violations.length, 0);
    assert.strictEqual(domain.checkScopeExit(rClose.state).length, 0);

    // 2. Double fclose
    const rDoubleClose = domain.transition(rClose.state, "fp", FILE_PROTOCOL, "fclose");
    assert.strictEqual(rDoubleClose.violations.length, 1);
    assert.strictEqual(rDoubleClose.violations[0]?.kind, "definite");
    assert.ok(rDoubleClose.violations[0]?.message.includes("Double fclose"));

    // 3. Leaked FILE * on scope exit (both definite and branch-possible)
    const exitLeak = domain.checkScopeExit(rOpen.state);
    assert.strictEqual(exitLeak.length, 1);
    assert.strictEqual(exitLeak[0]?.rule, "MISRA-C-22.1");
    assert.strictEqual(exitLeak[0]?.kind, "definite");

    const mergedLeak = domain.join(rOpen.state, rClose.state);
    const possibleLeak = domain.checkScopeExit(mergedLeak);
    assert.strictEqual(possibleLeak.length, 1);
    assert.strictEqual(possibleLeak[0]?.kind, "possible");

    // 4. fclose(NULL)
    const rMayFail = domain.transition(s0, "fp", FILE_PROTOCOL, "fopen_r_may_fail");
    const nullPath = domain.assumeResourceStates(rMayFail.state, "fp", FILE_PROTOCOL, ["null"]);
    const rCloseNull = domain.transition(nullPath, "fp", FILE_PROTOCOL, "fclose");
    assert.strictEqual(rCloseNull.violations.length, 1);
    assert.strictEqual(rCloseNull.violations[0]?.kind, "definite");
    assert.ok(rCloseNull.violations[0]?.message.includes("fclose(NULL)"));

    // 5. Read on write-only stream
    const wOpen = domain.transition(s0, "fp", FILE_PROTOCOL, "fopen_w");
    assert.strictEqual(wOpen.violations.length, 0);
    const rBadRead = domain.transition(wOpen.state, "fp", FILE_PROTOCOL, "fread");
    assert.strictEqual(rBadRead.violations.length, 1);
    assert.strictEqual(rBadRead.violations[0]?.rule, "MISRA-C-22.5");
    assert.ok(rBadRead.violations[0]?.message.includes("write-only"));
  });

  it("enforces MUTEX_PROTOCOL: double-lock, unlock-without-lock, exit-while-locked, and lock-order inversion cycles", () => {
    const domain = new TypestateDomain();
    let s = domain.initResource(domain.empty(), "A", MUTEX_PROTOCOL);
    s = domain.initResource(s, "B", MUTEX_PROTOCOL);

    // Unlock without lock
    const badUnlock = domain.transition(s, "A", MUTEX_PROTOCOL, "unlock");
    assert.strictEqual(badUnlock.violations.length, 1);
    assert.ok(badUnlock.violations[0]?.message.includes("without holding lock"));

    // Lock A -> Double lock A
    const lockA = domain.transition(s, "A", MUTEX_PROTOCOL, "lock");
    assert.strictEqual(lockA.violations.length, 0);
    const doubleLockA = domain.transition(lockA.state, "A", MUTEX_PROTOCOL, "lock");
    assert.strictEqual(doubleLockA.violations.length, 1);
    assert.ok(doubleLockA.violations[0]?.message.includes("Double-lock"));

    // Exit while locked
    const lockedExit = domain.checkScopeExit(lockA.state);
    assert.strictEqual(lockedExit.length, 1);
    assert.strictEqual(lockedExit[0]?.resourceId, "A");

    // Path 1: lock(A) -> lock(B) -> unlock(B) -> unlock(A)
    const p1b = domain.transition(lockA.state, "B", MUTEX_PROTOCOL, "lock");
    const p1ub = domain.transition(p1b.state, "B", MUTEX_PROTOCOL, "unlock");
    const p1ua = domain.transition(p1ub.state, "A", MUTEX_PROTOCOL, "unlock");
    assert.strictEqual(domain.checkScopeExit(p1ua.state).length, 0);
    assert.strictEqual(domain.detectLockOrderCycles(p1ua.state).length, 0);

    // Path 2: lock(B) -> lock(A) -> unlock(A) -> unlock(B)
    const p2b = domain.transition(s, "B", MUTEX_PROTOCOL, "lock");
    const p2a = domain.transition(p2b.state, "A", MUTEX_PROTOCOL, "lock");
    const p2ua = domain.transition(p2a.state, "A", MUTEX_PROTOCOL, "unlock");
    const p2ub = domain.transition(p2ua.state, "B", MUTEX_PROTOCOL, "unlock");

    // Combined state reveals lock-order inversion cycle A -> B -> A
    const combined = domain.join(p1ua.state, p2ub.state);
    const cycles = domain.detectLockOrderCycles(combined);
    assert.strictEqual(cycles.length, 1);
    assert.deepStrictEqual(cycles[0]?.cycle, ["A", "B", "A"]);
  });

  it("enforces HEAP_LEAK_PROTOCOL (MISRA 21.3 / 22.1) with escape reachability from return, globals, and out-params", () => {
    const domain = new TypestateDomain();
    let s = domain.initResource(domain.empty(), "h_leak", HEAP_LEAK_PROTOCOL);
    s = domain.initResource(s, "h_ret", HEAP_LEAK_PROTOCOL);
    s = domain.initResource(s, "h_glob", HEAP_LEAK_PROTOCOL);
    s = domain.initResource(s, "h_out", HEAP_LEAK_PROTOCOL);
    s = domain.initResource(s, "h_freed", HEAP_LEAK_PROTOCOL);

    s = domain.transition(s, "h_leak", HEAP_LEAK_PROTOCOL, "malloc").state;
    s = domain.transition(s, "h_ret", HEAP_LEAK_PROTOCOL, "malloc").state;
    s = domain.transition(s, "h_glob", HEAP_LEAK_PROTOCOL, "malloc").state;
    s = domain.transition(s, "h_out", HEAP_LEAK_PROTOCOL, "malloc").state;
    s = domain.transition(s, "h_freed", HEAP_LEAK_PROTOCOL, "malloc").state;

    // Escape h_ret via return, h_glob via global->node edge, h_out via out-parameter, and free h_freed
    s = domain.addPointsTo(s, "return", "h_ret");
    s = domain.addPointsTo(s, "global:head", "node0");
    s = domain.addPointsTo(s, "node0", "h_glob");
    s = domain.addPointsTo(s, "out:result", "h_out");
    s = domain.transition(s, "h_freed", HEAP_LEAK_PROTOCOL, "free").state;

    // Only h_leak is unreachable from return/globals/out-params
    const leaks = domain.checkScopeExit(s);
    assert.strictEqual(leaks.length, 1);
    assert.strictEqual(leaks[0]?.resourceId, "h_leak");
    assert.strictEqual(leaks[0]?.rule, "MISRA-C-21.3/22.1");
    assert.strictEqual(leaks[0]?.kind, "definite");

    // Double free detection
    const doubleFree = domain.transition(s, "h_freed", HEAP_LEAK_PROTOCOL, "free");
    assert.strictEqual(doubleFree.violations.length, 1);
    assert.ok(doubleFree.violations[0]?.message.includes("Double free"));

    // Branch where h_ret only escapes on one branch -> possible leak after join
    const branchEscaped = domain.addPointsTo(
      domain.transition(domain.empty(), "h_branch", HEAP_LEAK_PROTOCOL, "malloc").state,
      "return",
      "h_branch",
    );
    const branchUnescaped = domain.transition(domain.empty(), "h_branch", HEAP_LEAK_PROTOCOL, "malloc").state;
    const joinedBranch = domain.join(branchEscaped, branchUnescaped);
    const branchLeaks = domain.checkScopeExit(joinedBranch);
    assert.strictEqual(branchLeaks.length, 1);
    assert.strictEqual(branchLeaks[0]?.resourceId, "h_branch");
  });

  it("composes KnownBitsEnv and TypestateState inside ReducedProductDomain with interval reduction", () => {
    const rpDomain = new ReducedProductDomain(8);
    const tsDomain = new TypestateDomain();
    const kbDomain = new KnownBitsDomain(32);

    const b1 = ReducedProductState.top(8);
    const b2 = ReducedProductState.top(8);
    const kbA = kbDomain.assignConst(KnownBitsEnv.top(32), "x", 3n, 32);
    const kbB = kbDomain.assignConst(KnownBitsEnv.top(32), "x", 5n, 32);

    const tsOpen = tsDomain.transition(
      tsDomain.initResource(tsDomain.empty(), "fp", FILE_PROTOCOL),
      "fp",
      FILE_PROTOCOL,
      "fopen_r",
    ).state;
    const tsClosed = tsDomain.transition(tsOpen, "fp", FILE_PROTOCOL, "fclose").state;

    const s1 = new ReducedProductState(
      b1.intervals,
      b1.octagon,
      b1.varIndices,
      b1.arraySegments,
      false,
      b1.tvpi,
      b1.memory,
      kbA,
      tsOpen,
    ).reduce();
    const s2 = new ReducedProductState(
      b2.intervals,
      b2.octagon,
      b2.varIndices,
      b2.arraySegments,
      false,
      b2.tvpi,
      b2.memory,
      kbB,
      tsClosed,
    ).reduce();

    const joined = rpDomain.join(s1, s2);
    // KnownBits reduction on s1/s2 tightens intervals to [3, 3] and [5, 5] -> joined [3, 5]
    const xIval = joined.intervals.get("x");
    assert.strictEqual(xIval.low, 3);
    assert.strictEqual(xIval.high, 5);

    // Typestate retains both open_read and closed across join
    const fpStates = joined.typestate.getResource("fp")?.states;
    assert.ok(fpStates?.has("open_read"));
    assert.ok(fpStates?.has("closed"));
    assert.strictEqual(rpDomain.isLeq(s1, joined), true);
    assert.strictEqual(rpDomain.isLeq(s2, joined), true);
  });
});
