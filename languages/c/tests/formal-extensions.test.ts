// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";

import { FloatErrorEnv, FloatErrorValue, ReducedProductState } from "@modelscript/formal";
import { NumericalInterval } from "@modelscript/runtime";
import {
  exportCRoutineContract,
  exportCRoutineFromState,
  exportCRoutineRelationalSummary,
  exportCRoutineSummary,
  parseCScript,
  verifyBufferOverlapWithShapeAndSegments,
  verifyCRoutine,
  verifyCRoutineCFG,
  verifyEmbeddedConcurrency,
} from "../src/index.js";

// ---------------------------------------------------------------------------
// 1. Float Precision & NaN/Inf Verification
// ---------------------------------------------------------------------------

test("Float precision & NaN/Inf: detects catastrophic cancellation / tolerance breach", () => {
  const code = `
    float cancel(void) {
      float a = 1e8f;
      float b = 1.0f;
      float c = (a + b) - a;
      return c;
    }
  `;

  const res = verifyCRoutine(code, {
    floatPrecision: "float32",
    floatErrorTolerance: 1e-4,
    checkFloatPrecision: true,
    checkFloatNanInf: true,
  });

  const precisionDiags = res.diagnostics.filter((d) => d.code === "C_VERIFY_FLOAT_PRECISION");
  assert.ok(
    precisionDiags.length >= 1,
    `Expected C_VERIFY_FLOAT_PRECISION diagnostic, got: ${JSON.stringify(res.diagnostics)}`,
  );
  assert.equal(res.verified, false);
  assert.ok(res.floatErrors instanceof FloatErrorEnv);
});

test("Float precision & NaN/Inf: detects float32 overflow to Inf and NAN literal", () => {
  const overflowCode = `
    float overflow_fn(void) {
      float x = 1e38f;
      float y = x * 10.0f;
      return y;
    }
  `;
  const overflowRes = verifyCRoutine(overflowCode, {
    floatPrecision: "float32",
    checkFloatNanInf: true,
  });
  assert.ok(
    overflowRes.diagnostics.some((d) => d.code === "C_VERIFY_NAN_INF"),
    `Expected C_VERIFY_NAN_INF for float32 overflow, got: ${JSON.stringify(overflowRes.diagnostics)}`,
  );

  const nanCode = `
    double bad_nan(void) {
      double x = 0.0 / 0.0;
      return x;
    }
  `;
  const nanRes = verifyCRoutine(nanCode, {
    floatPrecision: "float64",
    checkFloatNanInf: true,
  });
  assert.ok(
    nanRes.diagnostics.some((d) => d.code === "C_VERIFY_NAN_INF"),
    `Expected C_VERIFY_NAN_INF for 0.0/0.0, got: ${JSON.stringify(nanRes.diagnostics)}`,
  );
});

test("Float precision & NaN/Inf: bounded double arithmetic passes within generous tolerance", () => {
  const safeCode = `
    double scale(double x) {
      double y = x * 2.0 + 1.0;
      return y;
    }
  `;

  const res = verifyCRoutine(safeCode, {
    inputIntervals: { x: { min: 1.0, max: 10.0 } },
    floatPrecision: "float64",
    floatErrorTolerance: 1e-6,
    checkFloatPrecision: true,
    checkFloatNanInf: true,
  });

  assert.equal(
    res.diagnostics.some((d) => d.code === "C_VERIFY_FLOAT_PRECISION" || d.code === "C_VERIFY_NAN_INF"),
    false,
    `Unexpected float diagnostics: ${JSON.stringify(res.diagnostics)}`,
  );
  assert.equal(res.verified, true);
});

// ---------------------------------------------------------------------------
// 2. Congruence-Aided Array Stride Proofs
// ---------------------------------------------------------------------------

test("Congruence domain: even-strided loop proves arr[i] within arr[7] (i in {0,2,4,6})", () => {
  const code = `
    int stride_sum(void) {
      int arr[7];
      int sum = 0;
      for (int i = 0; i < 8; i += 2) {
        arr[i] = i;
        sum = sum + arr[i];
      }
      return sum;
    }
  `;

  const res = verifyCRoutine(code);
  assert.equal(
    res.verified,
    true,
    `Expected stride_sum to verify cleanly via congruence, got: ${JSON.stringify(res.diagnostics)}`,
  );
  assert.ok(res.congruence !== undefined, "Expected congruence env on result");
});

test("Congruence domain: (i % 2 == 1) unreachable under i = 2 * k eliminates unsafe branch", () => {
  const code = `
    int even_guard(int k) {
      int arr[4];
      int i = 2 * k;
      if ((i % 2) == 1) {
        arr[99] = 1;
      } else {
        arr[k] = i;
      }
      return arr[k];
    }
  `;

  const { summary, routineResult } = verifyCRoutineCFG(code, {
    inputIntervals: { k: { min: 0, max: 3 } },
  });
  assert.equal(
    routineResult.verified,
    true,
    `Expected dead odd branch to be pruned cleanly, got: ${JSON.stringify(routineResult.diagnostics)}`,
  );
  const failingChecks = summary.checks.filter((c) => c.status !== "PROVEN_SAFE");
  assert.equal(failingChecks.length, 0);
});

// ---------------------------------------------------------------------------
// 3. AI-CEGAR Auto-Refined Pointer & Array Loop Proofs
// ---------------------------------------------------------------------------

test("AI-CEGAR: refines safe bounded array loop and discharges alarms", () => {
  const safeLoop = `
    int fill_safe(void) {
      int arr[5];
      int i = 0;
      while (i < 5) {
        arr[i] = i * 2;
        i = i + 1;
      }
      return arr[4];
    }
  `;

  const out = verifyCRoutineCFG(safeLoop, {
    aiCegar: true,
    maxLoopIterations: 64,
  });

  assert.ok(out.cegarReport !== undefined, "Expected cegarReport when aiCegar is enabled");
  assert.equal(
    out.routineResult.verified,
    true,
    `Expected safe loop to verify with AI-CEGAR, got: ${JSON.stringify(out.routineResult.diagnostics)}`,
  );
  assert.equal(out.cegarReport.witnessedCount, 0);
});

test("AI-CEGAR: detects off-by-one loop bound violation with concrete counterexample", () => {
  const offByOne = `
    int fill_oob(void) {
      int arr[5];
      int i = 0;
      while (i <= 5) {
        arr[i] = i;
        i = i + 1;
      }
      return 0;
    }
  `;

  const res = verifyCRoutine(offByOne, {
    aiCegar: true,
    maxLoopIterations: 64,
  });

  assert.equal(res.verified, false);
  assert.ok(res.cegarReport !== undefined, "Expected cegarReport on verifyCRoutine");
  assert.ok(
    res.cegarReport.witnessedCount >= 1 || res.diagnostics.some((d) => d.code === "C_VERIFY_OUT_OF_BOUNDS"),
    `Expected OOB witness or diagnostic, got cegarReport=${JSON.stringify(res.cegarReport)} diags=${JSON.stringify(res.diagnostics)}`,
  );
  const oobWithCex = res.diagnostics.find((d) => d.code === "C_VERIFY_OUT_OF_BOUNDS" && d.counterexample !== undefined);
  if (oobWithCex) {
    assert.ok(
      oobWithCex.counterexample && "i" in oobWithCex.counterexample,
      `Expected counterexample with variable i, got ${JSON.stringify(oobWithCex.counterexample)}`,
    );
  }
});

test("AI-CEGAR: pointer-chasing loop reports null deref on unchecked pointer", () => {
  const unsafePtrLoop = `
    void remove_node(struct list *l, struct node *target) {
      struct node **p = &l->head;
      while (*p != target) {
        p = &(*p)->next;
      }
      *p = target->next;
    }
  `;
  const unsafeRes = verifyCRoutine(unsafePtrLoop, { aiCegar: true });
  assert.equal(unsafeRes.verified, false);
  assert.ok(
    unsafeRes.diagnostics.some((d) => d.code === "C_VERIFY_NULL_DEREF"),
    `Expected C_VERIFY_NULL_DEREF diagnostic, got: ${JSON.stringify(unsafeRes.diagnostics)}`,
  );
});

// ---------------------------------------------------------------------------
// 4. Summary Exporter (ExternalRoutineContract & RelationalFunctionSummary)
// ---------------------------------------------------------------------------

test("Summary exporter: exports ExternalRoutineContract, RelationalFunctionSummary & SHA-256 proofDigest", () => {
  const code = `
    double linear_gain(double x) {
      double y = 2.0 * x + 1.0;
      return y;
    }
  `;

  const exported = exportCRoutineSummary(code, {
    routineName: "linear_gain",
    inputIntervals: { x: { min: 0.0, max: 10.0 } },
    floatPrecision: "float64",
    floatErrorTolerance: 1e-6,
  });

  assert.equal(exported.routineName, "linear_gain");
  assert.match(exported.proofDigest, /^[0-9a-f]{64}$/);
  assert.equal(exported.contract.proofDigest, exported.proofDigest);
  assert.equal(exported.contract.isCertifiedSafe, true);
  assert.equal(exported.contract.routineName, "linear_gain");

  const xInput = exported.contract.inputs.find((inp) => inp.name === "x");
  assert.ok(xInput !== undefined, `Expected input bound for x in ${JSON.stringify(exported.contract.inputs)}`);
  assert.equal(xInput.low, 0);
  assert.equal(xInput.high, 10);

  const retOut = exported.contract.outputs.find((out) => out.name === "__return__" || out.name === "y");
  assert.ok(
    retOut !== undefined,
    `Expected output bound for __return__/y in ${JSON.stringify(exported.contract.outputs)}`,
  );
  assert.ok(retOut.low >= 1 - 1e-9 && retOut.high <= 21 + 1e-9);
  assert.ok(
    typeof exported.maxFloatError === "number" && Number.isFinite(exported.maxFloatError),
    `Expected finite maxFloatError, got ${exported.maxFloatError}`,
  );
  assert.ok(exported.contract.assumptions.length >= 1);
  assert.ok(exported.contract.guarantees.length >= 1);

  // Also test direct helpers
  const contractOnly = exportCRoutineContract(code, {
    routineName: "linear_gain",
    inputIntervals: { x: { min: 0.0, max: 10.0 } },
  });
  assert.equal(contractOnly.proofDigest, exported.proofDigest);

  const relSummary = exportCRoutineRelationalSummary(code, {
    routineName: "linear_gain",
    inputIntervals: { x: { min: 0.0, max: 10.0 } },
  });
  assert.equal(relSummary.name, "linear_gain");
  assert.ok((relSummary.floatTransfers?.length ?? 0) >= 1);
});

test("Summary exporter: exportCRoutineFromState builds contract directly from ReducedProductState + FloatErrorEnv", () => {
  const stmts = parseCScript(`
    double custom_state_fn(double u) {
      double y = 2.0 * u;
      return y;
    }
  `);
  const base = ReducedProductState.top();
  const intervals = base.intervals
    .set("u", new NumericalInterval(0, 5))
    .set("__return__", new NumericalInterval(0, 10));

  const floatErrors = FloatErrorEnv.top("float64")
    .set("u", FloatErrorValue.interval(0, 5, "float64", 1e-15))
    .set("__return__", FloatErrorValue.interval(0, 10, "float64", 2e-15));

  const state = new ReducedProductState(
    intervals,
    base.octagon,
    base.varIndices,
    base.arraySegments,
    false,
    base.tvpi,
    base.memory,
    base.knownBits,
    base.typestate,
    floatErrors,
    base.congruence,
  );

  const exported = exportCRoutineFromState({
    routineName: "custom_state_fn",
    stmts,
    state,
    floatErrors,
    options: {
      inputIntervals: { u: { min: 0, max: 5 } },
      outputVars: ["__return__"],
    },
  });

  assert.equal(exported.routineName, "custom_state_fn");
  assert.match(exported.proofDigest, /^[0-9a-f]{64}$/);
  const uInp = exported.contract.inputs.find((inp) => inp.name === "u");
  assert.ok(uInp !== undefined);
  assert.equal(uInp.low, 0);
  assert.equal(uInp.high, 5);
  const retOut = exported.contract.outputs.find((out) => out.name === "__return__");
  assert.ok(retOut !== undefined);
  assert.equal(retOut.low, 0);
  assert.equal(retOut.high, 10);
  assert.equal(retOut.maxFloatError, 2e-15);
  assert.equal(exported.maxFloatError, 2e-15);
});

// ---------------------------------------------------------------------------
// 5. ISR Preemption & Ring-Buffer Invariant Checks via IC3Engine
// ---------------------------------------------------------------------------

test("ISR preemption IC3: detects priority-ceiling violation across task and high-priority ISR", () => {
  const unsafeCode = `
    int shared_sensor = 0;
    pthread_mutex_t lock_prio;

    void low_task(void) {
      pthread_mutex_lock(&lock_prio);
      shared_sensor = shared_sensor + 1;
      pthread_mutex_unlock(&lock_prio);
    }

    void ISR_Timer(void) {
      shared_sensor = shared_sensor + 2;
    }
  `;

  const report = verifyEmbeddedConcurrency(unsafeCode, {
    isrFunctions: ["ISR_Timer"],
    priorities: {
      low_task: 1,
      lock_prio: 2,
      ISR_Timer: 10,
    },
    verifyPreemptionIc3: true,
  });

  assert.equal(report.verified, false);
  assert.ok(
    report.diagnostics.some((d) => d.code === "MISRA_PRIORITY_CEILING_VIOLATION" || d.code === "MISRA_22_11_DATA_RACE"),
    `Expected priority-ceiling or data race diagnostic, got: ${JSON.stringify(report.diagnostics)}`,
  );
  assert.ok(
    report.diagnostics.some((d) => d.code === "MISRA_PRIORITY_CEILING_VIOLATION"),
    `Expected MISRA_PRIORITY_CEILING_VIOLATION diagnostic, got: ${JSON.stringify(report.diagnostics)}`,
  );
  assert.ok(
    report.ic3Checks && report.ic3Checks.some((c) => c.kind === "priority_ceiling_interleaving" && !c.safe),
    `Expected unsafe priority_ceiling_interleaving IC3 check, got: ${JSON.stringify(report.ic3Checks)}`,
  );

  // Raising priority ceiling >= ISR priority satisfies IC3 priority-ceiling invariant
  const raisedReport = verifyEmbeddedConcurrency(unsafeCode, {
    isrFunctions: ["ISR_Timer"],
    priorities: {
      low_task: 1,
      lock_prio: 10,
      ISR_Timer: 10,
    },
    verifyPreemptionIc3: true,
  });
  assert.equal(
    raisedReport.diagnostics.some((d) => d.code === "MISRA_PRIORITY_CEILING_VIOLATION"),
    false,
    `Expected no priority-ceiling violation when ceiling >= ISR priority: ${JSON.stringify(raisedReport.diagnostics)}`,
  );
  assert.ok(raisedReport.ic3Checks?.some((c) => c.kind === "priority_ceiling_interleaving" && c.safe));
});

test("ISR preemption IC3: passes when IRQ-disabled critical section guards shared resource", () => {
  const safeCode = `
    int shared_sensor = 0;

    void low_task(void) {
      __disable_irq();
      shared_sensor = shared_sensor + 1;
      __enable_irq();
    }

    void ISR_Timer(void) {
      shared_sensor = shared_sensor + 2;
    }
  `;

  const report = verifyEmbeddedConcurrency(safeCode, {
    isrFunctions: ["ISR_Timer"],
    priorities: {
      low_task: 1,
      ISR_Timer: 10,
    },
    verifyPreemptionIc3: true,
  });

  assert.equal(
    report.verified,
    true,
    `Expected IRQ-guarded shared access to pass, got: ${JSON.stringify(report.diagnostics)}`,
  );
});

test("ISR preemption IC3: lock-free SPSC ring buffer passes with guards + wrap, fails without wrap/guard", () => {
  const validRingBuf = `
    #include <stdatomic.h>
    #include <stdint.h>
    _Atomic uint32_t head = 0;
    _Atomic uint32_t tail = 0;
    uint32_t ring_buf[8];

    void ISR_Producer(uint32_t v) {
      uint32_t next = (head + 1) % 8;
      if (next != tail) {
        ring_buf[head] = v;
        head = next;
      }
    }

    uint32_t main_consumer(void) {
      uint32_t val = 0;
      if (head != tail) {
        val = ring_buf[tail];
        tail = (tail + 1) % 8;
      }
      return val;
    }
  `;

  const safeReport = verifyEmbeddedConcurrency(validRingBuf, {
    isrFunctions: ["ISR_Producer"],
    verifyPreemptionIc3: true,
  });

  assert.equal(
    safeReport.verified,
    true,
    `Expected valid SPSC ring buffer to verify cleanly, got: ${JSON.stringify(safeReport.diagnostics)}`,
  );
  assert.ok(
    safeReport.ic3Checks && safeReport.ic3Checks.some((c) => c.kind === "ring_buffer_invariant" && c.safe),
    `Expected safe ring_buffer_invariant IC3 check, got: ${JSON.stringify(safeReport.ic3Checks)}`,
  );

  const brokenRingBuf = `
    #include <stdatomic.h>
    #include <stdint.h>
    _Atomic uint32_t head = 0;
    _Atomic uint32_t tail = 0;
    uint32_t ring_buf[8];

    void ISR_Producer(uint32_t v) {
      ring_buf[head] = v;
      head = head + 1;
    }

    uint32_t main_consumer(void) {
      uint32_t val = ring_buf[tail];
      tail = tail + 1;
      return val;
    }
  `;

  const unsafeReport = verifyEmbeddedConcurrency(brokenRingBuf, {
    isrFunctions: ["ISR_Producer"],
    verifyPreemptionIc3: true,
  });

  assert.equal(unsafeReport.verified, false);
  assert.ok(
    unsafeReport.diagnostics.some((d) => d.code === "ISR_RING_BUFFER_INVARIANT_VIOLATION"),
    `Expected ISR_RING_BUFFER_INVARIANT_VIOLATION, got: ${JSON.stringify(unsafeReport.diagnostics)}`,
  );
});

// ---------------------------------------------------------------------------
// 6. ShapeDomain + ArraySegmentDomain Buffer-Overlap Detection (memcpy/memmove)
// ---------------------------------------------------------------------------

test("Buffer overlap: flags overlapping memcpy, allows non-overlapping memcpy and overlapping memmove", () => {
  const overlappingMemcpy = `
    void copy_overlap(void) {
      unsigned char buf[16];
      memcpy(buf + 4, buf, 8);
    }
  `;

  const overlapReport = verifyEmbeddedConcurrency(overlappingMemcpy, {
    checkBufferOverlap: true,
  });
  assert.equal(overlapReport.verified, false);
  assert.ok(
    overlapReport.diagnostics.some((d) => d.code === "MISRA_MEMCPY_OVERLAP"),
    `Expected MISRA_MEMCPY_OVERLAP, got: ${JSON.stringify(overlapReport.diagnostics)}`,
  );
  assert.ok(overlapReport.bufferOverlapChecks?.some((c) => c.definiteOverlap || c.mayOverlap));

  const nonOverlappingMemcpy = `
    void copy_disjoint(void) {
      unsigned char buf[16];
      memcpy(buf + 8, buf, 8);
    }
  `;
  const disjointReport = verifyEmbeddedConcurrency(nonOverlappingMemcpy, {
    checkBufferOverlap: true,
  });
  assert.equal(
    disjointReport.verified,
    true,
    `Expected non-overlapping buf+8 vs buf (len 8) to pass, got: ${JSON.stringify(disjointReport.diagnostics)}`,
  );

  const overlappingMemmove = `
    void move_overlap(void) {
      unsigned char buf[16];
      memmove(buf + 4, buf, 8);
    }
  `;
  const memmoveRes = verifyBufferOverlapWithShapeAndSegments(overlappingMemmove);
  assert.equal(memmoveRes.diagnostics.length, 0);
  assert.ok(memmoveRes.checks.some((c) => c.callee === "memmove" && c.safeViaMemmove));
});
