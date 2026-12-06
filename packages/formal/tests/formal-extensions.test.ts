// SPDX-License-Identifier: AGPL-3.0-or-later

import { NumericalInterval } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import {
  analyzeAffineDependence,
  analyzeMultiDimAffineDependence,
} from "../src/abstract_interpretation/affine_dependence.js";
import { TaintDomain, TaintEnv, TaintValue } from "../src/abstract_interpretation/taint_domain.js";
import {
  ALLOCATABLE_PROTOCOL,
  DMA_PROTOCOL,
  IRQ_PROTOCOL,
  OPTIONAL_ARG_PROTOCOL,
  TypestateDomain,
  TypestateState,
} from "../src/abstract_interpretation/typestate_domain.js";
import { FunctionSummaryRegistry } from "../src/abstract_interpretation/witness_refiner.js";
import { verifyBindCBoundary } from "../src/bind_c_verifier.js";
import { computeSourceFingerprint, getSharedVerificationProofCache } from "../src/proof_cache.js";

describe("Formal verification extensions (Stage 1)", () => {
  it("TaintDomain satisfies lattice operations, propagation, and sanitization", () => {
    const dom = new TaintDomain();
    const empty = TaintEnv.empty();
    const bot = dom.bottom();
    const top = dom.top();

    assert.strictEqual(dom.isTop(top), true);
    assert.strictEqual(dom.isBottom(bot), true);

    const t1 = dom.taint(empty, "buf", "fgets");
    const t2 = dom.taint(empty, "buf", "getenv");
    const joined = dom.join(t1, t2);
    assert.strictEqual(dom.isTainted(joined, "buf"), true);
    assert.deepStrictEqual([...joined.get("buf").sources].sort(), ["fgets", "getenv"]);

    const propagated = dom.propagate([joined.get("buf"), TaintValue.CLEAN]);
    assert.strictEqual(propagated.isTainted(), true);

    const sanitized = dom.sanitize(joined, "buf");
    assert.strictEqual(dom.isTainted(sanitized, "buf"), false);
    assert.strictEqual(dom.isLeq(sanitized, joined), true);
    assert.strictEqual(dom.isLeq(bot, sanitized), true);
    assert.strictEqual(dom.isLeq(joined, top), true);
  });

  it("TypestateDomain supports OPTIONAL_ARG, ALLOCATABLE, IRQ, and DMA protocols", () => {
    const dom = new TypestateDomain();

    // OPTIONAL_ARG_PROTOCOL
    const optInit = dom.initResource(TypestateState.empty(), "tol", OPTIONAL_ARG_PROTOCOL);
    const uncheckedUse = dom.transition(optInit, "tol", OPTIONAL_ARG_PROTOCOL, "use");
    assert.strictEqual(uncheckedUse.violations.length, 1);
    assert.strictEqual(uncheckedUse.violations[0]?.rule, "OPTIONAL_UNCHECKED_USE");

    const presentBranch = dom.transition(optInit, "tol", OPTIONAL_ARG_PROTOCOL, "present_true");
    const presentUse = dom.transition(presentBranch.state, "tol", OPTIONAL_ARG_PROTOCOL, "use");
    assert.strictEqual(presentUse.violations.length, 0);

    const absentBranch = dom.transition(optInit, "tol", OPTIONAL_ARG_PROTOCOL, "present_false");
    const absentUse = dom.transition(absentBranch.state, "tol", OPTIONAL_ARG_PROTOCOL, "use");
    assert.strictEqual(absentUse.violations[0]?.rule, "OPTIONAL_ABSENT_USE");

    // ALLOCATABLE_PROTOCOL
    const allocInit = dom.initResource(TypestateState.empty(), "arr", ALLOCATABLE_PROTOCOL);
    const badAccess = dom.transition(allocInit, "arr", ALLOCATABLE_PROTOCOL, "access");
    assert.strictEqual(badAccess.violations[0]?.rule, "ALLOCATABLE_UNALLOCATED_ACCESS");
    const okAlloc = dom.transition(allocInit, "arr", ALLOCATABLE_PROTOCOL, "allocate");
    const okAccess = dom.transition(okAlloc.state, "arr", ALLOCATABLE_PROTOCOL, "access");
    assert.strictEqual(okAccess.violations.length, 0);
    const okDealloc = dom.transition(okAccess.state, "arr", ALLOCATABLE_PROTOCOL, "deallocate");
    const doubleDealloc = dom.transition(okDealloc.state, "arr", ALLOCATABLE_PROTOCOL, "deallocate");
    assert.strictEqual(doubleDealloc.violations[0]?.rule, "ALLOCATABLE_DOUBLE_DEALLOCATE");

    // IRQ_PROTOCOL
    const irqInit = dom.initResource(TypestateState.empty(), "irq", IRQ_PROTOCOL);
    const irqDis = dom.transition(irqInit, "irq", IRQ_PROTOCOL, "disable_irq");
    assert.strictEqual(dom.checkScopeExit(irqDis.state)[0]?.rule, "IRQ_LEFT_DISABLED");
    const irqDouble = dom.transition(irqDis.state, "irq", IRQ_PROTOCOL, "disable_irq");
    assert.strictEqual(irqDouble.violations[0]?.rule, "IRQ_DOUBLE_DISABLE");

    // DMA_PROTOCOL
    const dmaInit = dom.initResource(TypestateState.empty(), "tx_buf", DMA_PROTOCOL);
    const dmaActive = dom.transition(dmaInit, "tx_buf", DMA_PROTOCOL, "dma_start");
    const dmaRace = dom.transition(dmaActive.state, "tx_buf", DMA_PROTOCOL, "cpu_write");
    assert.strictEqual(dmaRace.violations[0]?.rule, "DMA_CPU_WRITE_RACE");
    const dmaDone = dom.transition(dmaActive.state, "tx_buf", DMA_PROTOCOL, "dma_wait");
    assert.strictEqual(dom.checkScopeExit(dmaDone.state).length, 0);
  });

  it("analyzeAffineDependence distinguishes GCD/bounds disjointness from loop-carried races", () => {
    const bounds = new NumericalInterval(1, 10);

    // Even vs odd indices: A(2*i) vs A(2*j + 1) -> GCD disjoint
    const disjointGcd = analyzeAffineDependence(
      { coeff: 2, offset: 0, loopVar: "i" },
      { coeff: 2, offset: 1, loopVar: "i" },
      bounds,
    );
    assert.strictEqual(disjointGcd.dependent, false);
    if (!disjointGcd.dependent) {
      assert.strictEqual(disjointGcd.reason, "gcd_disjoint");
    }

    // Disjoint bounds: A(i) vs A(j + 10) for i, j in [1, 10]
    const disjointBounds = analyzeAffineDependence(
      { coeff: 1, offset: 0, loopVar: "i" },
      { coeff: 1, offset: 10, loopVar: "i" },
      bounds,
    );
    assert.strictEqual(disjointBounds.dependent, false);

    // Loop-independent: A(i) vs A(i)
    const loopIndep = analyzeAffineDependence(
      { coeff: 1, offset: 0, loopVar: "i" },
      { coeff: 1, offset: 0, loopVar: "i" },
      bounds,
    );
    assert.strictEqual(loopIndep.dependent, false);

    // Loop-carried race: A(i) vs A(i - 1)
    const race = analyzeAffineDependence(
      { coeff: 1, offset: 0, loopVar: "i" },
      { coeff: 1, offset: -1, loopVar: "i" },
      bounds,
    );
    assert.strictEqual(race.dependent, true);
    if (race.dependent) {
      assert.strictEqual(race.kind, "loop_carried");
      assert.ok(race.witness && race.witness.i !== race.witness.j);
    }
  });

  it("verifyBindCBoundary catches ABI mismatches, layout hazards, and summary violations", () => {
    const cSummaries = new FunctionSummaryRegistry();
    cSummaries.register({
      name: "compute_kernel",
      language: "c",
      indexBase: 0,
      params: [
        { name: "n", index: 0, requiredInterval: new NumericalInterval(1, 100) },
        { name: "buf", index: 1, requiresNonNull: true },
      ],
    });
    const fSummaries = new FunctionSummaryRegistry();
    fSummaries.register({
      name: "compute_kernel_f",
      language: "fortran",
      indexBase: 1,
      params: [
        { name: "n", index: 0, requiredInterval: new NumericalInterval(0, 200) },
        { name: "buf", index: 1, requiresNonNull: false },
      ],
    });

    const diags = verifyBindCBoundary(
      [
        {
          fortranName: "compute_kernel_f",
          bindCName: "compute_kernel",
          isFunction: false,
          params: [
            // Missing VALUE -> mismatch with C `int n`
            { name: "n", fortranType: "INTEGER(C_INT)", isValue: false },
            // Type mismatch: REAL(C_FLOAT) vs double * + 2D array layout warning
            { name: "buf", fortranType: "REAL(C_FLOAT)", isValue: false, rank: 2 },
          ],
          line: 10,
        },
      ],
      [
        {
          name: "compute_kernel",
          returnType: "void",
          params: [
            { name: "n", cType: "int", isPointer: false },
            { name: "buf", cType: "double *", isPointer: true },
          ],
          line: 3,
        },
      ],
      { fortranSummaries: fSummaries, cSummaries },
    );

    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has("BIND_C_VALUE_INDIRECTION_MISMATCH"));
    assert.ok(codes.has("BIND_C_TYPE_KIND_MISMATCH"));
    assert.ok(codes.has("BIND_C_ARRAY_LAYOUT_HAZARD"));
    assert.ok(codes.has("BIND_C_SUMMARY_INTERVAL_VIOLATION"));
    assert.ok(codes.has("BIND_C_SUMMARY_NULL_VIOLATION"));
  });

  it("analyzeMultiDimAffineDependence proves separable 2D loops safe and detects 2D loop-carried races", () => {
    const bounds = {
      i: new NumericalInterval(1, 10),
      j: new NumericalInterval(1, 8),
    };

    // Disjoint in dim 0 (even vs odd): A(2*i, j) vs A(2*i + 1, j)
    const safeEvenOdd = analyzeMultiDimAffineDependence(
      [
        { terms: [{ coeff: 2, loopVar: "i" }], offset: 0 },
        { terms: [{ coeff: 1, loopVar: "j" }], offset: 0 },
      ],
      [
        { terms: [{ coeff: 2, loopVar: "i" }], offset: 1 },
        { terms: [{ coeff: 1, loopVar: "j" }], offset: 0 },
      ],
      bounds,
    );
    assert.strictEqual(safeEvenOdd.dependent, false);
    if (!safeEvenOdd.dependent) {
      assert.strictEqual(safeEvenOdd.reason, "gcd_disjoint");
      assert.strictEqual(safeEvenOdd.disjointDimension, 0);
    }

    // Loop-independent: A(i, j) vs A(i, j)
    const indep2d = analyzeMultiDimAffineDependence(
      [
        { terms: [{ coeff: 1, loopVar: "i" }], offset: 0 },
        { terms: [{ coeff: 1, loopVar: "j" }], offset: 0 },
      ],
      [
        { terms: [{ coeff: 1, loopVar: "i" }], offset: 0 },
        { terms: [{ coeff: 1, loopVar: "j" }], offset: 0 },
      ],
      bounds,
    );
    assert.strictEqual(indep2d.dependent, false);
    if (!indep2d.dependent) {
      assert.strictEqual(indep2d.reason, "loop_independent");
    }

    // Loop-carried race: A(i, j) vs A(i - 1, j)
    const race2d = analyzeMultiDimAffineDependence(
      [
        { terms: [{ coeff: 1, loopVar: "i" }], offset: 0 },
        { terms: [{ coeff: 1, loopVar: "j" }], offset: 0 },
      ],
      [
        { terms: [{ coeff: 1, loopVar: "i" }], offset: -1 },
        { terms: [{ coeff: 1, loopVar: "j" }], offset: 0 },
      ],
      bounds,
    );
    assert.strictEqual(race2d.dependent, true);
    if (race2d.dependent) {
      assert.strictEqual(race2d.kind, "loop_carried");
      assert.ok(race2d.witness?.["i"]);
    }
  });

  it("computeSourceFingerprint and getSharedVerificationProofCache memoize deterministically", () => {
    const fp1 = computeSourceFingerprint("int f(int x) { return x + 1; }", "c-v1");
    const fp2 = computeSourceFingerprint("int f(int x) { return x + 1; }", "c-v1");
    const fp3 = computeSourceFingerprint("int f(int x) { return x + 2; }", "c-v1");
    assert.strictEqual(fp1, fp2);
    assert.notStrictEqual(fp1, fp3);

    const cache = getSharedVerificationProofCache();
    let computes = 0;
    const first = cache.getOrCompute(fp1, "c-ext-test", () => {
      computes++;
      return { status: "proven_safe", invariantOrCertificate: "ok" };
    });
    const second = cache.getOrCompute(fp1, "c-ext-test", () => {
      computes++;
      return { status: "proven_safe", invariantOrCertificate: "ok" };
    });
    assert.strictEqual(computes, 1);
    assert.strictEqual(first.invariantOrCertificate, second.invariantOrCertificate);
  });
});
