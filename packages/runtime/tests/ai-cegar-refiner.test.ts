// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CFGEdgeKind,
  GenericCFG,
  type CFGEdge,
  type CFGInstruction,
} from "../src/formal/abstract_interpretation/cfg.js";
import type { RTECheckResult } from "../src/formal/abstract_interpretation/fixpoint_solver.js";
import {
  NumericalInterval as Interval,
  IntervalEnvironment,
} from "../src/formal/abstract_interpretation/interval_domain.js";
import { ReducedProductState } from "../src/formal/abstract_interpretation/reduced_product.js";
import {
  RelationalSummaryRegistry,
  synthesizeRelationalSummaryFromState,
  type RelationalFunctionSummary,
} from "../src/formal/abstract_interpretation/relational_summary.js";
import { TvpiState } from "../src/formal/abstract_interpretation/tvpi_domain.js";
import { AiCegarRefiner, type AiCfgAlarmSpec } from "../src/formal/chc/ai_cegar_refiner.js";
import type { ExprNode, NonlinearConstraint } from "../src/formal/hc4_contractor.js";

function v(name: string): ExprNode {
  return { kind: "var", name };
}

function c(value: number): ExprNode {
  return { kind: "const", value };
}

function add(left: ExprNode, right: ExprNode): ExprNode {
  return { kind: "add", left, right };
}

function sub(left: ExprNode, right: ExprNode): ExprNode {
  return { kind: "sub", left, right };
}

function cmp(expr: ExprNode, rel: NonlinearConstraint["rel"], rhs: number): NonlinearConstraint {
  return { expr, rel, rhs };
}

describe("Wave 0 Track R2: Relational Summaries & Hybrid AI-CEGAR Refiner", () => {
  it("synthesizes relational summaries from ReducedProductState (Octagon + TVPI + Intervals)", () => {
    let state = ReducedProductState.top(8);
    state = new ReducedProductState(
      state.intervals.set("x", new Interval(1, 4)).set("ret", new Interval(0, 100)),
      state.octagon,
      state.varIndices,
      state.arraySegments,
      false,
      state.tvpi,
      state.memory,
      state.knownBits,
      state.typestate,
    );

    const xIdx = state.getVarIndex("x");
    const retIdx = state.getVarIndex("ret");
    // Octagon constraint: ret - x <= 5 and x - ret <= -2 (so ret >= x + 2)
    state.octagon.assumeDiff(retIdx, xIdx, 5);
    state.octagon.assumeDiff(xIdx, retIdx, -2);
    // TVPI exact affine relation: ret - 2*x == 1
    state.tvpi.addInequality("ret", "x", 1, -2, 1);
    state.tvpi.addInequality("ret", "x", -1, 2, -1);

    const summary = synthesizeRelationalSummaryFromState({
      name: "affine_fn",
      state,
      params: ["x"],
      returnVar: "ret",
      floatTransfers: [
        {
          paramName: "x",
          maxInputErrorScale: 2,
          additiveRoundingError: 1e-6,
          precision: "float32",
        },
      ],
    });

    assert.equal(summary.name, "affine_fn");
    assert.ok(summary.returnInterval);
    assert.equal(summary.returnInterval.low, 3);
    assert.equal(summary.returnInterval.high, 9);
    assert.ok(summary.relationalConstraints.length >= 2);
    assert.ok(summary.octagonBounds && summary.octagonBounds.relations.length >= 2);
    assert.ok(summary.tvpiBounds && summary.tvpiBounds.pairs.size > 0);
    assert.equal(summary.floatTransfers?.length, 1);

    // Apply synthesized summary to a narrower caller input x in [2, 3]
    const reg = new RelationalSummaryRegistry();
    reg.registerRelational(summary);
    const applied = reg.applyRelationalSummary(
      "affine_fn",
      IntervalEnvironment.top().set("x", new Interval(2, 3)),
      undefined,
      { x: 5e-7 },
      { returnVar: "out" },
    );

    assert.equal(applied.found, true);
    assert.equal(applied.satisfiedPreconditions, true);
    assert.ok(Math.abs(applied.returnInterval.low - 5) < 1e-6);
    assert.ok(Math.abs(applied.returnInterval.high - 7) < 1e-6);
    assert.ok(Math.abs(applied.returnFloatError - (2 * 5e-7 + 1e-6)) < 1e-12);
  });

  it("narrows intervals, TVPI relations, and float error bounds across a multi-step call chain", () => {
    const registry = new RelationalSummaryRegistry();

    const stage1: RelationalFunctionSummary = {
      name: "stage1",
      language: "c",
      returnVar: "r1",
      params: [{ name: "x", index: 0, requiredInterval: new Interval(0, 10) }],
      returnInterval: new Interval(-100, 100),
      relationalConstraints: [
        { coeffs: { r1: 1, x: -2 }, rhs: 1, kind: "==" }, // r1 == 2*x + 1
      ],
      floatTransfers: [
        {
          paramName: "x",
          maxInputErrorScale: 2,
          additiveRoundingError: 1e-6,
          precision: "float32",
        },
      ],
    };

    const stage2: RelationalFunctionSummary = {
      name: "stage2",
      language: "c",
      returnVar: "r2",
      params: [{ name: "u", index: 0, requiredInterval: new Interval(0, 50) }],
      returnInterval: Interval.TOP,
      relationalConstraints: [],
      octagonBounds: {
        relations: [
          { lhs: "r2", rhs: "u", op: "-", upperBound: 5 },
          { lhs: "u", rhs: "r2", op: "-", upperBound: -5 }, // r2 == u + 5
        ],
      },
      floatTransfers: [
        {
          paramName: "u",
          maxInputErrorScale: 1,
          additiveRoundingError: 5e-7,
          precision: "float32",
        },
      ],
    };

    const stage3: RelationalFunctionSummary = {
      name: "stage3",
      language: "c",
      returnVar: "r3",
      params: [{ name: "v", index: 0, requiredInterval: new Interval(0, 50) }],
      returnInterval: Interval.TOP,
      relationalConstraints: [
        { coeffs: { r3: 1, v: -0.5 }, rhs: -3, kind: "==" }, // r3 == 0.5*v - 3
      ],
      floatTransfers: [
        {
          paramName: "v",
          maxInputErrorScale: 0.5,
          additiveRoundingError: 1e-15,
          precision: "float64",
        },
      ],
    };

    registry.registerRelational(stage1);
    registry.registerRelational(stage2);
    registry.registerRelational(stage3);

    // Caller state: x0 in [1, 3], ref in [1, 3] with x0 <= ref in TVPI, initial float error 1e-7
    const tvpi0 = TvpiState.top();
    tvpi0.addInequality("x0", "ref", 1, -1, 0); // x0 - ref <= 0
    const env0 = IntervalEnvironment.top().set("x0", new Interval(1, 3)).set("ref", new Interval(1, 3));
    const err0 = new Map<string, number>([["x0", 1e-7]]);

    // Step 1: y1 = stage1(x0) => [3, 7], err = 2*1e-7 + 1e-6 = 1.2e-6
    const step1 = registry.applyRelationalSummary("stage1", env0, tvpi0, err0, {
      argMapping: { x: "x0" },
      returnVar: "y1",
    });
    assert.equal(step1.satisfiedPreconditions, true);
    assert.ok(Math.abs(step1.returnInterval.low - 3) < 1e-9);
    assert.ok(Math.abs(step1.returnInterval.high - 7) < 1e-9);
    assert.ok(Math.abs(step1.returnFloatError - 1.2e-6) < 1e-12);
    // TVPI transitive closure derives y1 - 2*ref <= 1
    const { poly: y1RefPoly, swapped } = step1.tvpi.getPolygon("y1", "ref");
    const boundY1Minus2Ref = swapped ? y1RefPoly.support(-2, 1) : y1RefPoly.support(1, -2);
    assert.ok(boundY1Minus2Ref <= 1 + 1e-6);

    // Step 2: y2 = stage2(y1) => [8, 12], err = 1*1.2e-6 + 5e-7 = 1.7e-6
    const step2 = registry.applyRelationalSummary("stage2", step1.intervals, step1.tvpi, step1.floatErrors, {
      argMapping: { u: "y1" },
      returnVar: "y2",
    });
    assert.equal(step2.satisfiedPreconditions, true);
    assert.ok(Math.abs(step2.returnInterval.low - 8) < 1e-9);
    assert.ok(Math.abs(step2.returnInterval.high - 12) < 1e-9);
    assert.ok(Math.abs(step2.returnFloatError - 1.7e-6) < 1e-12);

    // Step 3: y3 = stage3(y2) => [1, 3], err = 0.5*1.7e-6 + 1e-15
    const step3 = registry.applyRelationalSummary("stage3", step2.intervals, step2.tvpi, step2.floatErrors, {
      argMapping: { v: "y2" },
      returnVar: "y3",
    });
    assert.equal(step3.satisfiedPreconditions, true);
    assert.ok(Math.abs(step3.returnInterval.low - 1) < 1e-9);
    assert.ok(Math.abs(step3.returnInterval.high - 3) < 1e-9);
    assert.ok(Math.abs(step3.returnFloatError - (0.5 * 1.7e-6 + 1e-15)) < 1e-15);

    // Precondition violation detection when argument exceeds [0, 10]
    const badCall = registry.applyRelationalSummary(
      "stage1",
      IntervalEnvironment.top().set("x0", new Interval(-5, 5)),
      undefined,
      undefined,
      { argMapping: { x: "x0" }, returnVar: "y_bad" },
    );
    assert.equal(badCall.satisfiedPreconditions, false);
    assert.deepEqual(badCall.violatedParams, ["x"]);
  });

  it("skips proven_safe AI checks, discharges loop false positive via CHC + Craig interpolant threshold feedback", () => {
    const cfg = new GenericCFG();
    const entry = cfg.createBlock("entry");
    const header = cfg.createBlock("loop_header");
    const body = cfg.createBlock("loop_body");
    const exit = cfg.createBlock("exit");

    // entry: i = 0; safeDenom = 4; check 100 / safeDenom (proven_safe on Pass 1)
    // Loop limit (25) is enforced on the branch guard without appearing as a CFG literal or octagon variable;
    // offset = 30 is supplied in initialState.
    const LOOP_LIMIT = 25;
    const instInitI = cfg.createInstruction("assign_const", "i", [0]);
    const instInitDenom = cfg.createInstruction("assign_const", "safeDenom", [4]);
    const instSafeDiv = cfg.createInstruction("div", "qSafe", [100, "safeDenom"]);
    entry.addInstruction(instInitI);
    entry.addInstruction(instInitDenom);
    entry.addInstruction(instSafeDiv);

    // body: i = i + 1
    const instInc = cfg.createInstruction("inc", "i", ["i", 1]);
    body.addInstruction(instInc);

    // exit: denom = (offset - 2) - i (where offset = 28); qExit = 100 / denom
    // Without threshold 25, Octagon widening (i - offset <= -1) bounds i <= 27, so exit gets i in [25, 27]
    // and denom = 26 - [25, 27] = [-1, 1] -> potential_bug!
    // With threshold 25 from CHC/Craig interpolant (n <= 25), Pass 2 converges to i in [0, 25], exit i == 25, denom == 1 -> proven_safe!
    const instSub = cfg.createInstruction("sub_offset", "denom", ["offset", "i"]);
    const instLoopDiv = cfg.createInstruction("div", "qExit", [100, "denom"]);
    exit.addInstruction(instSub);
    exit.addInstruction(instLoopDiv);

    // Use structured condition object so FixpointSolver.extractDynamicThresholds does NOT scrape 15 statically
    cfg.addEdge(entry.id, header.id, CFGEdgeKind.Normal);
    cfg.addEdge(header.id, body.id, CFGEdgeKind.TrueBranch, { lhs: "i", op: "<", rhs: "n" });
    cfg.addEdge(body.id, header.id, CFGEdgeKind.Normal);
    cfg.addEdge(header.id, exit.id, CFGEdgeKind.FalseBranch, { lhs: "i", op: ">=", rhs: "n" });

    const transferFn = (
      inst: CFGInstruction,
      inState: ReducedProductState,
      collector: (check: RTECheckResult) => void,
    ): ReducedProductState => {
      if (inst.op === "assign_const") {
        const val = inst.operands![0] as number;
        return new ReducedProductState(
          inState.intervals.set(inst.targetVar!, Interval.const(val)),
          inState.octagon,
          inState.varIndices,
          inState.arraySegments,
          false,
          inState.tvpi,
          inState.memory,
          inState.knownBits,
          inState.typestate,
        );
      }
      if (inst.op === "inc") {
        const cur = inState.intervals.get("i");
        return new ReducedProductState(
          inState.intervals.set("i", cur.add(Interval.ONE)),
          inState.octagon,
          inState.varIndices,
          inState.arraySegments,
          false,
          inState.tvpi,
          inState.memory,
          inState.knownBits,
          inState.typestate,
        );
      }
      if (inst.op === "sub_offset") {
        const offsetIv = inState.intervals.get("offset");
        const iIv = inState.intervals.get("i");
        const denomIv = offsetIv.sub(Interval.const(2)).sub(iIv);
        return new ReducedProductState(
          inState.intervals.set("denom", denomIv),
          inState.octagon,
          inState.varIndices,
          inState.arraySegments,
          false,
          inState.tvpi,
          inState.memory,
          inState.knownBits,
          inState.typestate,
        );
      }
      if (inst.op === "div") {
        const num = Interval.const(inst.operands![0] as number);
        const denomVar = inst.operands![1] as string;
        const denomIv = inState.intervals.get(denomVar);
        const divRes = num.div(denomIv);
        const verdict: RTECheckResult["verdict"] =
          divRes.divisionByZero === "never"
            ? "proven_safe"
            : divRes.divisionByZero === "definite"
              ? "definite_bug"
              : "potential_bug";
        collector({
          instId: inst.id,
          category: "division_by_zero",
          verdict,
          description: `Division by ${denomVar} (${denomIv.toString()})`,
        });
        return inState;
      }
      return inState;
    };

    const edgeTransferFn = (edge: CFGEdge, outState: ReducedProductState): ReducedProductState => {
      if (edge.kind === CFGEdgeKind.TrueBranch) {
        const iIv = outState.intervals.get("i");
        const narrowed = iIv.meet(new Interval(-Infinity, LOOP_LIMIT - 1));
        if (narrowed.isBottom()) return ReducedProductState.bottom();
        return new ReducedProductState(
          outState.intervals.set("i", narrowed),
          outState.octagon,
          outState.varIndices,
          outState.arraySegments,
          false,
          outState.tvpi,
          outState.memory,
          outState.knownBits,
          outState.typestate,
        );
      }
      if (edge.kind === CFGEdgeKind.FalseBranch) {
        const iIv = outState.intervals.get("i");
        const narrowed = iIv.meet(new Interval(LOOP_LIMIT, Infinity));
        if (narrowed.isBottom()) return ReducedProductState.bottom();
        return new ReducedProductState(
          outState.intervals.set("i", narrowed),
          outState.octagon,
          outState.varIndices,
          outState.arraySegments,
          false,
          outState.tvpi,
          outState.memory,
          outState.knownBits,
          outState.typestate,
        );
      }
      return outState;
    };

    let builderCallsForSafeCheck = 0;
    const refiner = new AiCegarRefiner({
      maxCegarIterations: 8,
      maxFrames: 10,
      baseThresholds: [-1, 0, 1, 10, 100, 1000],
    });

    const initState = ReducedProductState.top(8);
    const initialParamState = new ReducedProductState(
      initState.intervals.set("offset", Interval.const(28)),
      initState.octagon,
      initState.varIndices,
      initState.arraySegments,
      false,
      initState.tvpi,
      initState.memory,
      initState.knownBits,
      initState.typestate,
    );

    const report = refiner.refineWithThresholds(
      {
        cfg,
        transferFn,
        edgeTransferFn,
        initialState: initialParamState,
      },
      (check): AiCfgAlarmSpec | null => {
        if (check.instId === instSafeDiv.id) {
          builderCallsForSafeCheck++;
        }
        if (check.instId === instLoopDiv.id) {
          return {
            id: "alarm_loop_exit_div",
            instId: check.instId,
            kind: "div_by_zero",
            nodeId: exit.label,
            line: 24,
            message: "Potential division by zero in 30 - i after loop",
            variables: ["i", "n"],
            initConstraints: [cmp(v("i"), "==", 0), cmp(v("n"), "==", 25)],
            transitionConstraints: [
              cmp(sub(v("i_prime"), v("i")), "==", 1),
              cmp(sub(v("n_prime"), v("n")), "==", 0),
              cmp(sub(v("i"), v("n")), "<=", -1),
            ],
            safetyCondition: [cmp(sub(c(26), v("i")), ">=", 1)],
          };
        }
        return null;
      },
    );

    // Fast AI proved instSafeDiv safe on Pass 1, so CHC builder was never even called for it
    assert.equal(builderCallsForSafeCheck, 0);
    assert.ok(report.initialSummary);
    assert.equal(report.initialSummary.provenSafeCount, 1);
    assert.equal(report.initialSummary.potentialBugCount, 1);

    assert.equal(report.skippedSafeCount, 1);
    assert.equal(report.dischargedCount, 1);
    assert.equal(report.witnessedCount, 0);
    assert.equal(report.inconclusiveCount, 0);

    const outcome = report.outcomes[0];
    assert.ok(outcome);
    assert.equal(outcome.alarmId, "alarm_loop_exit_div");
    assert.equal(outcome.status, "discharged");
    assert.equal(outcome.verdict, "proven_safe");
    assert.equal(outcome.classification, "green");
    assert.equal(outcome.skippedByAi, false);
    assert.ok(outcome.invariant && outcome.invariant.length > 0);
    assert.ok(outcome.extractedThresholds.includes(25));
    assert.ok(outcome.extractedPredicates.length >= 1);

    // Second AI pass triggered with threshold 25 proves both checks safe in FixpointSolver itself!
    assert.equal(report.secondAiPassTriggered, true);
    assert.ok(report.refinedSummary);
    assert.equal(report.refinedSummary.potentialBugCount, 0);
    assert.equal(report.refinedSummary.provenSafeCount, 2);
    assert.ok(report.refinedChecks.every((chk) => chk.verdict === "proven_safe"));
  });

  it("witnesses a genuine reachable bug with a concrete multi-step counterexample trace", () => {
    const cfg = new GenericCFG();
    const entry = cfg.createBlock("entry");
    const header = cfg.createBlock("loop_header");
    const body = cfg.createBlock("loop_body");
    const exit = cfg.createBlock("exit");

    const instInit = cfg.createInstruction("init_cnt", "cnt", [0]);
    const instDiv = cfg.createInstruction("buggy_div", "res", [1, "cnt_minus_3"]);
    entry.addInstruction(instInit);
    body.addInstruction(instDiv);

    cfg.addEdge(entry.id, header.id, CFGEdgeKind.Normal);
    cfg.addEdge(header.id, body.id, CFGEdgeKind.TrueBranch, "cnt < 5");
    cfg.addEdge(body.id, header.id, CFGEdgeKind.Normal);
    cfg.addEdge(header.id, exit.id, CFGEdgeKind.FalseBranch, "cnt >= 5");

    const transferFn = (
      inst: CFGInstruction,
      inState: ReducedProductState,
      collector: (check: RTECheckResult) => void,
    ): ReducedProductState => {
      if (inst.op === "init_cnt") {
        return new ReducedProductState(
          inState.intervals.set("cnt", Interval.ZERO),
          inState.octagon,
          inState.varIndices,
          inState.arraySegments,
          false,
          inState.tvpi,
          inState.memory,
          inState.knownBits,
          inState.typestate,
        );
      }
      if (inst.op === "buggy_div") {
        const cntIv = inState.intervals.get("cnt");
        const denomIv = cntIv.sub(Interval.const(3));
        const divRes = Interval.ONE.div(denomIv);
        collector({
          instId: inst.id,
          category: "division_by_zero",
          verdict:
            divRes.divisionByZero === "never"
              ? "proven_safe"
              : divRes.divisionByZero === "definite"
                ? "definite_bug"
                : "potential_bug",
          description: `Division by (cnt - 3) with cnt in ${cntIv.toString()}`,
        });
        return new ReducedProductState(
          inState.intervals.set("cnt", cntIv.add(Interval.ONE)),
          inState.octagon,
          inState.varIndices,
          inState.arraySegments,
          false,
          inState.tvpi,
          inState.memory,
          inState.knownBits,
          inState.typestate,
        );
      }
      return inState;
    };

    const edgeTransferFn = (edge: CFGEdge, outState: ReducedProductState): ReducedProductState => {
      const cntIv = outState.intervals.get("cnt");
      const narrowed =
        edge.kind === CFGEdgeKind.TrueBranch
          ? cntIv.meet(new Interval(-Infinity, 4))
          : edge.kind === CFGEdgeKind.FalseBranch
            ? cntIv.meet(new Interval(5, Infinity))
            : cntIv;
      if (narrowed.isBottom()) return ReducedProductState.bottom();
      return new ReducedProductState(
        outState.intervals.set("cnt", narrowed),
        outState.octagon,
        outState.varIndices,
        outState.arraySegments,
        false,
        outState.tvpi,
        outState.memory,
        outState.knownBits,
        outState.typestate,
      );
    };

    const refiner = new AiCegarRefiner({ maxCegarIterations: 5, maxFrames: 8 });
    const report = refiner.refine({ cfg, transferFn, edgeTransferFn }, (check): AiCfgAlarmSpec => ({
      id: "alarm_reachable_div_zero",
      instId: check.instId,
      kind: "div_by_zero",
      nodeId: body.label,
      line: 42,
      message: "Reachable division by zero when cnt reaches 3",
      variables: ["cnt"],
      initConstraints: [cmp(v("cnt"), "==", 0)],
      transitionConstraints: [cmp(sub(v("cnt_prime"), v("cnt")), "==", 1), cmp(v("cnt"), "<=", 4)],
      // Safety requires cnt <= 2 (so 3 - cnt >= 1); violated at depth 3 when cnt == 3!
      safetyCondition: [cmp(v("cnt"), "<=", 2)],
    }));

    assert.equal(report.dischargedCount, 0);
    assert.equal(report.witnessedCount, 1);
    assert.equal(report.inconclusiveCount, 0);

    const outcome = report.outcomes[0];
    assert.ok(outcome);
    assert.equal(outcome.alarmId, "alarm_reachable_div_zero");
    assert.equal(outcome.status, "witnessed");
    assert.equal(outcome.verdict, "definite_bug");
    assert.equal(outcome.classification, "red");
    assert.equal(outcome.skippedByAi, false);
    assert.ok(outcome.counterexample);
    assert.ok(Math.abs((outcome.counterexample["cnt"] ?? NaN) - 3) < 1e-4);
    assert.ok(outcome.counterexampleTrace && outcome.counterexampleTrace.length >= 4);
    assert.equal(report.refinedChecks[0]?.verdict, "definite_bug");
  });

  it("returns inconclusive when verification frame budget is insufficient", () => {
    const alarm: AiCfgAlarmSpec = {
      id: "alarm_budget_exceeded",
      kind: "shift_ub",
      nodeId: "bb_shift",
      line: 90,
      message: "Counter reaches hazard beyond shallow frame bound",
      variables: ["k"],
      initConstraints: [cmp(v("k"), "==", 0)],
      transitionConstraints: [cmp(sub(v("k_prime"), v("k")), "==", 1)],
      safetyCondition: [cmp(v("k"), "<=", 5)],
    };

    const refiner = new AiCegarRefiner({ maxCegarIterations: 2, maxFrames: 2 });
    const report = refiner.refine([alarm]);
    assert.equal(report.inconclusiveCount, 1);
    assert.equal(report.outcomes[0]?.status, "inconclusive");
    assert.equal(report.outcomes[0]?.verdict, "potential_bug");
    assert.equal(report.outcomes[0]?.classification, "orange");
  });
});
