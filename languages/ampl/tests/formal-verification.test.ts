// SPDX-License-Identifier: AGPL-3.0-or-later

import { verifyDispatchPhysicsSafety, type PlantReachabilityEnvelope } from "@modelscript/formal";
import { PBox } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeAmplConvexity,
  analyzeAmplPresolveAI,
  certifyAmplSolution,
  exportAmplDispatchEnvelope,
  instantiateAmpl,
  parseAmplData,
  parseAmplModel,
  solveAmpl,
  verifyAmplDimensions,
  verifyAmplFormal,
  verifyAmplRobustFeasibility,
} from "../src/index.js";

test("L7.1 [M9520] Presolve-AI proves early infeasibility and extracts minimal IIS with SourceRange (TVPI & Octagon & HC4)", () => {
  // 1a. Linear / TVPI infeasible system with an unrelated slack constraint `Extra`
  const tvpiSrc = `
    var x >= 0, <= 5;
    var y >= 0, <= 5;
    var z >= 0, <= 100;

    minimize Obj: x + y + z;

    s.t. LowSum:
      2 * x + y >= 16;

    s.t. Unrelated:
      z <= 50;
  `;
  const model1 = parseAmplModel(tvpiSrc);
  const prob1 = instantiateAmpl(model1);
  const res1 = analyzeAmplPresolveAI(prob1, model1);

  assert.strictEqual(res1.feasible, false);
  const diag1 = res1.diagnostics.find((d) => d.code === 9520);
  assert.ok(diag1, "Expected M9520 EARLY_INFEASIBILITY diagnostic");
  assert.ok(diag1.range, "Expected SourceRange on M9520 diagnostic");
  assert.ok(
    res1.minimalIis.some((m) => m.name === "LowSum"),
    "Minimal IIS must include LowSum",
  );
  assert.ok(!res1.minimalIis.some((m) => m.name === "Unrelated"), "Minimal IIS must exclude unrelated constraint");

  // 1b. Octagonal difference cycle infeasibility: x - y <= 1, y - z <= 1, z - x <= -3
  const octSrc = `
    var x integer >= 0, <= 10;
    var y integer >= 0, <= 10;
    var z integer >= 0, <= 10;
    var w >= 0, <= 10;

    minimize Obj: x + w;
    s.t. D1: x - y <= 1;
    s.t. D2: y - z <= 1;
    s.t. D3: z - x <= -3;
    s.t. Slack: w <= 5;
  `;
  const model2 = parseAmplModel(octSrc);
  const prob2 = instantiateAmpl(model2);
  const res2 = analyzeAmplPresolveAI(prob2, model2);

  assert.strictEqual(res2.feasible, false);
  assert.ok(res2.diagnostics.some((d) => d.code === 9520));
  const iisNames2 = res2.minimalIis.map((m) => m.name);
  assert.ok(iisNames2.includes("D1") && iisNames2.includes("D2") && iisNames2.includes("D3"));
  assert.ok(!iisNames2.includes("Slack"));

  // 1c. Nonlinear HC4 infeasibility: x^2 + y^2 <= 1 with x >= 2
  const hc4Src = `
    var x >= 2, <= 10;
    var y >= 0, <= 10;
    minimize Obj: x + y;
    s.t. Circle: x^2 + y^2 <= 1;
  `;
  const model3 = parseAmplModel(hc4Src);
  const prob3 = instantiateAmpl(model3);
  const res3 = analyzeAmplPresolveAI(prob3, model3);

  assert.strictEqual(res3.feasible, false);
  assert.ok(res3.diagnostics.some((d) => d.code === 9520));
  assert.ok(res3.minimalIis.some((m) => m.name === "Circle"));
});

test("L7.2 [M9521] Presolve-AI detects unbounded models without false positives on bounded recession cones", () => {
  // Unbounded along coupled ray (x1, x2) -> (+inf, +inf)
  const unboundedSrc = `
    var x1 >= 0;
    var x2 >= 0;
    maximize Profit: x1;
    s.t. Coupled: x1 - x2 <= 10;
  `;
  const mUnb = parseAmplModel(unboundedSrc);
  const rUnb = analyzeAmplPresolveAI(instantiateAmpl(mUnb), mUnb);
  assert.strictEqual(rUnb.feasible, true);
  assert.strictEqual(rUnb.unbounded, true);
  assert.ok(
    rUnb.diagnostics.some((d) => d.code === 9521),
    "Expected M9521 UNBOUNDED_MODEL",
  );

  // Bounded below despite infinite variable upper bounds: min x - y s.t. x - y >= 0
  const boundedSrc = `
    var x >= 0;
    var y >= 0;
    minimize Diff: x - y;
    s.t. NonNegDiff: x - y >= 0;
  `;
  const mBnd = parseAmplModel(boundedSrc);
  const rBnd = analyzeAmplPresolveAI(instantiateAmpl(mBnd), mBnd);
  assert.strictEqual(rBnd.feasible, true);
  assert.strictEqual(rBnd.unbounded, false);
  assert.strictEqual(rBnd.diagnostics.filter((d) => d.code === 9521).length, 0);
});

test("L7.3 [M9522] Presolve-AI detects weak Big-M constants and synthesizes tight OBBT bounds", () => {
  // Coupled constraint `Budget: x + y <= 15` tightens OBBT Big-M for `Link: x + y <= 100000 * z`
  const bigMSrc = `
    var x >= 0, <= 20;
    var y >= 0, <= 20;
    var z binary;

    minimize Cost: x + y + 10 * z;

    s.t. Budget: x + y <= 15;
    s.t. Link: x + y <= 100000 * z;
  `;
  const model = parseAmplModel(bigMSrc);
  const prob = instantiateAmpl(model);
  const res = analyzeAmplPresolveAI(prob, model);

  assert.strictEqual(res.feasible, true);
  const weakDiag = res.diagnostics.find((d) => d.code === 9522);
  assert.ok(weakDiag, "Expected M9522 WEAK_BIG_M warning");
  assert.ok(weakDiag.range, "Expected SourceRange on M9522");

  const linkEntry = res.bigMAnalysis.find((b) => b.constraintName === "Link");
  assert.ok(linkEntry, "Expected Big-M synthesis entry for Link");
  assert.strictEqual(linkEntry.isWeak, true);
  assert.strictEqual(linkEntry.currentBigM, 100000);
  assert.ok(
    linkEntry.synthesizedTightBigM <= 15 + 1e-6,
    `Expected tight Big-M <= 15, got ${linkEntry.synthesizedTightBigM}`,
  );
});

test("L7.4 [M9523] DCP Curvature & Interval Hessian Analyzer certifies convex NLP and flags nonconvexity", () => {
  // 4a. Strictly convex DCP + PSD quadratic objective & convex constraints
  const convexSrc = `
    var x >= 1, <= 10;
    var y >= 0, <= 10;
    minimize Obj: x^2 + x * y + y^2 + exp(x);
    s.t. LogCon: log(x) >= 0;
    s.t. Cap: x + y <= 12;
  `;
  const mConv = parseAmplModel(convexSrc);
  const rConv = analyzeAmplConvexity(instantiateAmpl(mConv), mConv);
  assert.strictEqual(rConv.isGloballyConvex, true);
  assert.strictEqual(rConv.diagnostics.length, 0);

  // 4b. Non-DCP expression certified convex via Interval Hessian Gershgorin/Cholesky:
  //     f(x, y) = 4*x^2 + 2*x*y + 4*y^2 + 0.1*sin(x)
  //     Hessian diag >= 8 - 0.1 = 7.9, off-diag = 2 => Gershgorin min eig >= 5.9 > 0!
  const hessConvexSrc = `
    var x >= 0, <= 2;
    var y >= 0, <= 2;
    minimize Obj: 4 * x^2 + 2 * x * y + 4 * y^2 + 0.1 * sin(x);
    s.t. SumLim: x + y <= 3;
  `;
  const mHess = parseAmplModel(hessConvexSrc);
  const rHess = analyzeAmplConvexity(instantiateAmpl(mHess), mHess);
  assert.strictEqual(rHess.isGloballyConvex, true);
  assert.ok((rHess.objective.gershgorinEigenBounds?.[0] ?? -1) > 0);
  assert.strictEqual(rHess.objective.choleskyPsd, true);

  // 4c. Nonconvex objective (maximize convex x^2) and nonconvex equality constraint (x^2 + y^2 = 1)
  const nonconvexSrc = `
    var x >= -2, <= 2;
    var y >= -2, <= 2;
    maximize NonConvObj: x^2 + y^2;
    s.t. CircleEq: x^2 + y^2 = 1;
  `;
  const mNon = parseAmplModel(nonconvexSrc);
  const rNon = analyzeAmplConvexity(instantiateAmpl(mNon), mNon);
  assert.strictEqual(rNon.isGloballyConvex, false);
  const m9523 = rNon.diagnostics.filter((d) => d.code === 9523);
  assert.strictEqual(m9523.length, 2, "Expected M9523 on both NonConvObj and CircleEq");
  assert.ok(m9523.every((d) => d.range !== undefined));
});

test("L7.5 [M9524] Outward-rounded KKT & strong-duality certifier verifies optimal LP and rejects corrupted duals", async () => {
  const lpSrc = `
    var x1 >= 0, <= 100;
    var x2 >= 0, <= 100;

    maximize Profit: 3 * x1 + 2 * x2 + 10;

    s.t. C1: x1 + x2 <= 4;
    s.t. C2: x1 + 3 * x2 <= 6;
  `;
  const model = parseAmplModel(lpSrc);
  const prob = instantiateAmpl(model);
  const sol = await solveAmpl(prob, { solver: "pure-js" });
  assert.strictEqual(sol.status, "OPTIMAL");

  const okCert = certifyAmplSolution(prob, sol, { model, requireDuals: true });
  assert.strictEqual(okCert.certified, true);
  assert.strictEqual(okCert.primalFeasible, true);
  assert.strictEqual(okCert.dualFeasible, true);
  assert.strictEqual(okCert.complementarySlacknessOk, true);
  assert.strictEqual(okCert.dualityGapOk, true);
  assert.ok(okCert.kktGap < 1e-6, `Expected KKT gap < 1e-6, got ${okCert.kktGap}`);
  assert.strictEqual(okCert.diagnostics.length, 0);

  // Corrupt dual multiplier so strong duality & stationarity fail
  const badSol = {
    ...sol,
    duals: { ...sol.duals, C1: 99 },
  };
  const badCert = certifyAmplSolution(prob, badSol, { model, requireDuals: true });
  assert.strictEqual(badCert.certified, false);
  assert.ok(
    badCert.diagnostics.some((d) => d.code === 9524),
    "Expected M9524 KKT_CERTIFICATE_FAILED",
  );
});

test("L7.6 [M9525] PBox & HC4 robust feasibility verifier catches worst-case and probabilistic violations", () => {
  const modSrc = `
    param demand := 10;
    param cap := 15;
    var gen >= 0, <= 20;

    minimize Cost: 2 * gen;
    s.t. ServeLoad: gen >= demand;
    s.t. CapLim: gen <= cap;
  `;
  const model = parseAmplModel(modSrc);
  const prob = instantiateAmpl(model);

  // Nominal setpoint gen = 10 satisfies demand = 10, but fails under demand in [9, 11]
  const nominalSol = { gen: 10 };
  const failReport = verifyAmplRobustFeasibility(prob, nominalSol, { demand: { low: 9, high: 11 } }, { model });
  assert.strictEqual(failReport.robustlyFeasible, false);
  const diag = failReport.diagnostics.find((d) => d.code === 9525);
  assert.ok(diag, "Expected M9525 ROBUST_INFEASIBILITY");
  assert.ok(diag.range, "Expected SourceRange on M9525");
  const loadCheck = failReport.constraints.find((c) => c.name === "ServeLoad");
  assert.ok(loadCheck && loadCheck.counterexample?.["demand"] === 11);

  // Robust setpoint gen = 12 passes both worst-case interval [9, 11] and PBox Uniform(9, 11)
  const robustSol = { gen: 12 };
  const passReport = verifyAmplRobustFeasibility(
    prob,
    robustSol,
    { demand: PBox.fromUniform(9, 11, 16) },
    { model, minSatisfactionProb: 0.99 },
  );
  assert.strictEqual(passReport.robustlyFeasible, true);
  assert.strictEqual(passReport.diagnostics.length, 0);

  // Also test with parsed .dat data on indexed model
  const indexedMod = parseAmplModel(`
    set BUS;
    param load {BUS};
    var gen {BUS} >= 0, <= 20;
    minimize Cost: sum {b in BUS} gen[b];
    s.t. Balance {b in BUS}: gen[b] >= load[b];
  `);
  const indexedDat = parseAmplData(`
    set BUS := B1;
    param load := B1 10;
  `);
  const indexedProb = instantiateAmpl(indexedMod, indexedDat);
  const indexedRobustFail = verifyAmplRobustFeasibility(
    indexedProb,
    { "gen[B1]": 10 },
    { load: { low: 9, high: 11 } },
    { model: indexedMod, data: indexedDat },
  );
  assert.strictEqual(indexedRobustFail.robustlyFeasible, false);
  assert.ok(indexedRobustFail.diagnostics.some((d) => d.code === 9525));
});

test("L7.7 [M9526] DimensionalTheoryOracle verifies physical units and flags dimensional mismatches", () => {
  const goodSrc = `
    param mass := 2;       # unit: kg
    var accel >= 0;        # unit: m/s^2
    var force >= 0;        # unit: N

    minimize MinF: force;
    s.t. Newton: force = mass * accel;
  `;
  const goodModel = parseAmplModel(goodSrc);
  const goodDim = verifyAmplDimensions(goodModel, undefined, { sourceText: goodSrc });
  assert.strictEqual(goodDim.verified, true);
  assert.strictEqual(goodDim.diagnostics.length, 0);

  const badSrc = `
    suffix unit symbolic;
    param dist := 10;      # unit: m
    var time >= 1;         # unit: s
    var vel >= 0;          # unit: m/s
    let badForce.unit := "N";
    var badForce >= 0;

    minimize MinV: vel + badForce; # M9526: m/s + N mismatch
    s.t. BadSum: dist + time <= 20; # M9526: m + s mismatch
    s.t. BadTrig: sin(dist) <= 1;   # M9526: sin(m) requires dimensionless
  `;
  const badModel = parseAmplModel(badSrc);
  const badDim = verifyAmplDimensions(badModel, undefined, { sourceText: badSrc });
  assert.strictEqual(badDim.verified, false);
  const m9526 = badDim.diagnostics.filter((d) => d.code === 9526);
  assert.ok(m9526.length >= 3, `Expected at least 3 M9526 diagnostics, got ${m9526.length}`);
});

test("L7.8 Unified verifyAmplFormal + exportAmplDispatchEnvelope co-verifies with runtime PlantReachabilityEnvelope", async () => {
  const modSrc = `
    param voltPenalty := 100;    # unit: MW
    var P_gen1 >= 0.5, <= 3.0;   # unit: MW
    var V_bus1 >= 0.95, <= 1.05; # unit: pu

    minimize DispatchCost: 20 * P_gen1 + voltPenalty * (V_bus1 - 1.0)^2;

    s.t. GenCap: P_gen1 <= 2.8;
    s.t. VoltBand: 0.96 <= V_bus1 <= 1.04;
  `;

  const model = parseAmplModel(modSrc);
  const prob = instantiateAmpl(model);
  const sol = await solveAmpl(prob, { solver: "pure-js" });

  // Verify unified formal report
  const report = verifyAmplFormal(modSrc, undefined, {
    solution: sol,
    uncertainParams: {
      P_gen1: { low: -0.05, high: 0.05 },
      V_bus1: { low: -0.005, high: 0.005 },
    },
  });

  assert.strictEqual(
    report.verified,
    true,
    `Expected verified=true, got diagnostics: ${JSON.stringify(report.diagnostics)}`,
  );
  assert.strictEqual(report.presolve.feasible, true);
  assert.strictEqual(report.convexity.isGloballyConvex, true);
  assert.strictEqual(report.dimensional.verified, true);
  assert.strictEqual(report.solutionCertificate?.certified, true);
  assert.strictEqual(report.robustCertificate?.robustlyFeasible, true);

  const envelope = exportAmplDispatchEnvelope(prob, sol, {
    model,
    uncertaintyBox: {
      P_gen1: { low: -0.05, high: 0.05 },
      V_bus1: { low: -0.005, high: 0.005 },
    },
  });

  assert.strictEqual(envelope.sourceLanguage, "ampl");
  assert.strictEqual(envelope.isCertifiedOptimal, true);
  assert.strictEqual(envelope.isRobustlyFeasible, true);
  assert.match(envelope.proofDigest ?? "", /^[0-9a-f]{64}$/);

  const gridEnvelope: PlantReachabilityEnvelope = {
    sourceLanguage: "modelica",
    systemName: "Microgrid_Plant",
    stateBounds: {
      P_gen1: { low: 0.2, high: 3.1 },
      V_bus1: { low: 0.94, high: 1.06 },
    },
    safetyMargins: { thermalMargin: 0.2 },
    isCertifiedSafe: true,
  };

  const coVerify = verifyDispatchPhysicsSafety(envelope, gridEnvelope, { maxKktGap: 1e-4 });
  assert.strictEqual(coVerify.verified, true);
  assert.strictEqual(coVerify.status, "CERTIFIED_SAFE");
});
