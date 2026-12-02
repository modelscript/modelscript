// SPDX-License-Identifier: AGPL-3.0-or-later

import { CFGEdgeKind, FixpointSolver, ReducedProductState, SmtWitnessRefiner } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { parseCScript } from "../src/ast.js";
import { createCCfgTransferFunctions, CtoCFGLowerer } from "../src/formal/c-cfg-lowerer.js";
import { verifyCRoutine, verifyCRoutineCFG } from "../src/formal/verifier.js";

describe("@modelscript/c Statement-Level CFG Lowerer, Relational Bounds & Trace Partitioning", () => {
  test("lowers C if/else, while, for, break, continue, and return into GenericCFG with natural loops and RPO", () => {
    const src = `
int compute(int n) {
  int acc = 0;
  if (n > 0) {
    acc = 1;
  } else {
    acc = -1;
  }
  int k = 0;
  while (k < n) {
    k += 1;
    if (k == 5) {
      continue;
    }
    if (k == 8) {
      break;
    }
  }
  for (int i = 0; i < 10; i += 1) {
    acc += i;
  }
  return acc;
}
`;
    const stmts = parseCScript(src);
    const cfg = new CtoCFGLowerer().lower(stmts);

    // Must have TrueBranch and FalseBranch edges
    const trueEdges = cfg.edges.filter((e) => e.kind === CFGEdgeKind.TrueBranch);
    const falseEdges = cfg.edges.filter((e) => e.kind === CFGEdgeKind.FalseBranch);
    const returnEdges = cfg.edges.filter((e) => e.kind === CFGEdgeKind.Return);
    assert.ok(trueEdges.length >= 5, `Expected >= 5 TrueBranch edges, got ${trueEdges.length}`);
    assert.ok(falseEdges.length >= 5, `Expected >= 5 FalseBranch edges, got ${falseEdges.length}`);
    assert.ok(returnEdges.length >= 1, `Expected >= 1 Return edge, got ${returnEdges.length}`);

    // Natural loop detection must find both the while loop and the for loop
    const loops = cfg.detectNaturalLoops();
    const headerLabels = new Set(loops.map((l) => cfg.getBlock(l.headerBlockId)?.label));
    assert.ok(headerLabels.has("while_header"), `Expected while_header natural loop, got ${[...headerLabels]}`);
    assert.ok(headerLabels.has("for_header"), `Expected for_header natural loop, got ${[...headerLabels]}`);

    // RPO starts at entry and covers all blocks
    const rpo = cfg.computeRPO();
    assert.equal(rpo[0], cfg.entryBlockId);
    assert.equal(rpo.length, cfg.blocks.size);
  });

  test("infers tight interval and Octagon/TVPI relational bounds on for (int i = 0; i < 10; i++)", () => {
    const src = `
void loop_bounds() {
  int arr[10];
  int n = 10;
  int sum = 0;
  for (int i = 0; i < n; i += 1) {
    int j = i + 1;
    arr[i] = j;
    sum += i;
  }
}
`;
    const stmts = parseCScript(src);
    const cfg = new CtoCFGLowerer().lower(stmts);
    const { instructionTransfer, edgeTransfer } = createCCfgTransferFunctions();
    const solver = new FixpointSolver(cfg, instructionTransfer, undefined, 20, edgeTransfer);
    const summary = solver.solve(ReducedProductState.top(32));

    // Zero OOB errors because i is proven in [0, 9] inside for_body
    const oobChecks = summary.checks.filter((c) => c.category === "array_out_of_bounds");
    assert.equal(oobChecks.length, 0, `Expected no array OOB checks, got: ${JSON.stringify(oobChecks)}`);

    // Locate for_body and for_exit blocks
    const forBody = Array.from(cfg.blocks.values()).find((b) => b.label === "for_body");
    const forExit = Array.from(cfg.blocks.values()).find((b) => b.label === "for_exit");
    assert.ok(forBody, "Expected for_body block");
    assert.ok(forExit, "Expected for_exit block");

    const bodyIn = summary.blockEntryStates.get(forBody.id)!;
    const bodyOut = summary.blockExitStates.get(forBody.id)!;
    const exitIn = summary.blockEntryStates.get(forExit.id)!;

    // Interval bounds inside loop body: i in [0, 9]
    const iBody = bodyIn.intervals.get("i");
    assert.equal(iBody.low, 0);
    assert.equal(iBody.high, 9);

    // Octagon relational bound inside loop body: i - n <= -1 (i < n)
    const idxI = bodyIn.varIndices.get("i");
    const idxN = bodyIn.varIndices.get("n");
    assert.ok(idxI !== undefined && idxN !== undefined, "Expected i and n tracked in OctagonDBM");
    assert.equal(bodyIn.octagon.checkDiff(idxI, idxN, -1), true, "Expected OctagonDB invariant i - n <= -1");

    // Relational affine assignment j = i + 1 tracked in Octagon & TVPI at body exit
    const idxJOut = bodyOut.varIndices.get("j");
    const idxIOut = bodyOut.varIndices.get("i");
    assert.ok(idxJOut !== undefined && idxIOut !== undefined);
    assert.equal(bodyOut.octagon.checkDiff(idxJOut, idxIOut, 1), true, "Expected j - i <= 1");
    assert.equal(bodyOut.octagon.checkDiff(idxIOut, idxJOut, -1), true, "Expected i - j <= -1");

    // At loop exit, i >= 10 and loop upper bound yields i == 10
    const iExit = exitIn.intervals.get("i");
    assert.equal(iExit.low, 10);
    assert.equal(iExit.high, 10);
  });

  test("correlates boolean-flag branches via TracePartitionedState to avoid false-positive null dereferences", () => {
    // Pattern 1: unknown `cond` with malloc + null check in second correlated branch
    const mallocCorrelated = `
void f(int cond) {
  int ok = cond;
  int *p = NULL;
  if (ok) {
    p = malloc(4);
  }
  if (ok) {
    if (p != NULL) *p = 1;
  }
}
`;
    const res1 = verifyCRoutine(mallocCorrelated);
    assert.equal(
      res1.verified,
      true,
      `Correlated malloc + null check should verify cleanly, got: ${JSON.stringify(res1.diagnostics)}`,
    );

    // Pattern 2: unknown `cond` with stack address `&x` in correlated branch (no inner null check needed!)
    const stackCorrelated = `
void g(int cond) {
  int x = 0;
  int ok = cond;
  int *p = NULL;
  if (ok) {
    p = &x;
  }
  if (ok) {
    *p = 2;
  }
}
`;
    const res2 = verifyCRoutine(stackCorrelated);
    assert.equal(
      res2.verified,
      true,
      `Correlated stack pointer assignment should avoid false-positive null deref, got: ${JSON.stringify(res2.diagnostics)}`,
    );

    // Pattern 3: constant `ok = 1`
    const constFlag = `
void h() {
  int x = 0;
  int ok = 1;
  int *p = NULL;
  if (ok) {
    p = &x;
  }
  if (ok) {
    *p = 2;
  }
}
`;
    const res3 = verifyCRoutine(constFlag);
    assert.equal(res3.verified, true, `Constant flag should verify cleanly, got: ${JSON.stringify(res3.diagnostics)}`);

    // Soundness check A: dereferencing in negated branch `if (!ok)` MUST still report null deref
    const wrongBranch = `
void bad1(int cond) {
  int x = 0;
  int ok = cond;
  int *p = NULL;
  if (ok) {
    p = &x;
  }
  if (!ok) {
    *p = 2;
  }
}
`;
    const badRes1 = verifyCRoutine(wrongBranch);
    assert.equal(badRes1.verified, false);
    assert.ok(badRes1.diagnostics.some((d) => d.code === "C_VERIFY_NULL_DEREF"));

    // Soundness check B: overwriting `ok` between branches invalidates the partition and catches null deref
    const mutatedFlag = `
void bad2(int cond, int cond2) {
  int x = 0;
  int ok = cond;
  int *p = NULL;
  if (ok) {
    p = &x;
  }
  ok = cond2;
  if (ok) {
    *p = 2;
  }
}
`;
    const badRes2 = verifyCRoutine(mutatedFlag);
    assert.equal(badRes2.verified, false);
    assert.ok(badRes2.diagnostics.some((d) => d.code === "C_VERIFY_NULL_DEREF"));
  });

  test("supports witness-guided refinement (SmtWitnessRefiner) via verifyCRoutineCFG", () => {
    const src = `
void divide_input(double d) {
  double y = 10.0 / d;
}
`;
    // Without WitnessRefiner: d in [-2, 2] triggers potential_bug
    const unrefined = verifyCRoutineCFG(src, {
      inputIntervals: { d: { min: -2, max: 2 } },
    });
    assert.equal(unrefined.summary.potentialBugCount, 1);
    assert.equal(unrefined.summary.definiteBugCount, 0);
    assert.equal(unrefined.routineResult.verified, false);

    // With SmtWitnessRefiner checking d == 0: upgrades potential_bug -> definite_bug with witness d = 0
    const satRefiner = new SmtWitnessRefiner((check) => {
      if (check.category !== "division_by_zero") return null;
      return {
        errorConstraints: [{ expr: { kind: "var", name: "d" }, rel: "==", rhs: 0 }],
      };
    });
    const satRefined = verifyCRoutineCFG(src, {
      inputIntervals: { d: { min: -2, max: 2 } },
      witnessRefiner: satRefiner,
    });
    assert.equal(satRefined.summary.definiteBugCount, 1);
    assert.equal(satRefined.summary.potentialBugCount, 0);
    const refinedCheck = satRefined.summary.checks[0]!;
    assert.equal(refinedCheck.verdict, "definite_bug");
    assert.ok(refinedCheck.witnessValues?.["d"] !== undefined, "Expected concrete SMT witness for d");
    assert.ok(Math.abs(Number(refinedCheck.witnessValues!["d"])) < 1e-3);

    // With SmtWitnessRefiner proving UNSAT (e.g., extra invariant d^2 + 1 == 0): upgrades to proven_safe
    const unsatRefiner = new SmtWitnessRefiner((check) => {
      if (check.category !== "division_by_zero") return null;
      return {
        errorConstraints: [
          {
            expr: {
              kind: "add",
              left: { kind: "sqr", child: { kind: "var", name: "d" } },
              right: { kind: "const", value: 1 },
            },
            rel: "==",
            rhs: 0,
          },
        ],
      };
    });
    const unsatRefined = verifyCRoutineCFG(src, {
      inputIntervals: { d: { min: -2, max: 2 } },
      witnessRefiner: unsatRefiner,
    });
    assert.equal(unsatRefined.summary.provenSafeCount, 1);
    assert.equal(unsatRefined.summary.potentialBugCount, 0);
    assert.equal(unsatRefined.summary.checks[0]!.verdict, "proven_safe");
  });
});
