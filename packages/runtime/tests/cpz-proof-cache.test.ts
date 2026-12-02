// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { ConstrainedPolynomialZonotope, propagateHybridStepWithCpz } from "../src/analysis/cpz_hybrid_reach.js";
import type { HybridAutomaton } from "../src/analysis/hybrid_flowpipe.js";
import { PolynomialZonotope } from "../src/analysis/polynomial_zonotope.js";
import { Interval } from "../src/analysis/wasm_interval.js";
import { TaylorModel } from "../src/analysis/wasm_taylor_model.js";
import { BinOp, DAEBuilder, EqKind, Variability, VarType } from "../src/dae/wasm_dae.js";
import { VerificationProofCache } from "../src/formal/proof_cache.js";
import { ProofManifestGenerator } from "../src/formal/proof_manifest.js";

function buildTestArena(gain: number, bias: number, extraVar = false): { arena: DAEBuilder; exprId: number } {
  const arena = new DAEBuilder();
  arena.addVariable("u", VarType.Real, Variability.Parameter);
  arena.addVariable("x", VarType.Real, Variability.Continuous);
  if (extraVar) {
    arena.addVariable("aux", VarType.Real, Variability.Continuous);
  }
  const rhs = arena.addBinaryExpr(
    BinOp.Add,
    arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(gain), arena.addNameExpr("u")),
    arena.addRealLiteral(bias),
  );
  arena.addEquation(EqKind.Simple, arena.addNameExpr("x"), rhs);
  return { arena, exprId: rhs };
}

describe("ConstrainedPolynomialZonotope (CPZ) & Hybrid Guard Splitting", () => {
  it("polynomial mapping + domain-splitting guard intersection strictly tightens curved enclosures while preserving soundness", () => {
    // Start with box x0 ∈ [-1, 1], x1 ∈ [-1, 1]
    const initCpz = ConstrainedPolynomialZonotope.fromBox([new Interval(-1, 1), new Interval(-1, 1)]);

    // Map (x0, x1) -> (y0, y1) = (x0, x0^2 + 0.05 * x1)
    // Quadratic part Q[1][0][0] = 1 -> (0, x0^2)
    const Q: number[][][] = [
      [
        [0, 0],
        [0, 0],
      ],
      [
        [1, 0],
        [0, 0],
      ],
    ];
    const linearPart = initCpz.linearMap([
      [1, 0],
      [0, 0.05],
    ]);
    const quadPart = initCpz.quadraticMap(Q);
    const bananaCpz = linearPart.exactAdd(quadPart);

    const preBox = bananaCpz.toIntervalBox();
    assert.ok(Math.abs(preBox[0]!.lo - -1) < 1e-12);
    assert.ok(Math.abs(preBox[0]!.hi - 1) < 1e-12);
    assert.ok(preBox[1]!.lo >= -0.05 - 1e-12 && preBox[1]!.hi <= 1.05 + 1e-12);

    // Naive box intersection with guard y1 <= 0.25 leaves y0 untouched at [-1, 1] (width 2.0)
    const naiveBoxPost = [
      new Interval(preBox[0]!.lo, preBox[0]!.hi),
      new Interval(preBox[1]!.lo, Math.min(preBox[1]!.hi, 0.25)),
    ];
    const naiveY0Width = naiveBoxPost[0]!.width;
    assert.strictEqual(naiveY0Width, 2.0);

    // CPZ guard intersection WITHOUT splitting cannot resolve quadratic dependence of y1 on α0
    const noSplitCpz = bananaCpz.intersectHalfspace([0, 1], 0.25);
    const noSplitBox = noSplitCpz.toIntervalBox();

    // CPZ guard intersection WITH domain splitting + shrinkWrap LP tightening
    const splitRes = bananaCpz.intersectGuardWithDomainSplitting(
      { normal: [0, 1], threshold: 0.25, operator: "<=" },
      { maxSplits: 5, maxSubdomains: 64, shrinkWrap: true },
    );

    assert.strictEqual(splitRes.feasible, true);
    assert.ok(splitRes.splitCount > 0, "should split sensitive factor α0");

    // Also verify pure domain-splitting pruning (without LP shrinkWrap) prunes infeasible subdomains
    const pureSplitRes = bananaCpz.intersectGuardWithDomainSplitting(
      { normal: [0, 1], threshold: 0.25, operator: "<=" },
      { maxSplits: 5, maxSubdomains: 64, shrinkWrap: false },
    );
    assert.strictEqual(pureSplitRes.feasible, true);
    assert.ok(pureSplitRes.prunedCount > 0, "pure domain splitting must prune outer infeasible subdomains");
    assert.ok(pureSplitRes.enclosure[0]!.width < naiveY0Width * 0.7);

    const tightY0Width = splitRes.enclosure[0]!.width;
    const tightCpzBox = splitRes.cpz.toIntervalBox();

    // Exact feasible range for y0 satisfies y0^2 - 0.05 <= 0.25 => |y0| <= sqrt(0.30) ≈ 0.5477 (width ≈ 1.0954)
    assert.ok(
      tightY0Width < naiveY0Width * 0.65,
      `Expected split CPZ width (${tightY0Width}) to be much tighter than naive box (${naiveY0Width})`,
    );
    assert.ok(
      tightY0Width < noSplitBox[0]!.width,
      `Expected split CPZ width (${tightY0Width}) < non-split width (${noSplitBox[0]!.width})`,
    );
    assert.ok(tightCpzBox[0]!.width <= tightY0Width + 1e-9);
    assert.ok(splitRes.enclosure[1]!.hi <= 0.25 + 1e-9);

    // Soundness check: every sampled true point satisfying y1 <= 0.25 must lie inside splitRes.enclosure & splitRes.cpz
    const samples = 41;
    let verifiedFeasiblePoints = 0;
    for (let i = 0; i <= samples; i++) {
      const a0 = -1 + (2 * i) / samples;
      for (let j = 0; j <= samples; j++) {
        const a1 = -1 + (2 * j) / samples;
        const y0 = a0;
        const y1 = a0 * a0 + 0.05 * a1;
        if (y1 <= 0.25 + 1e-12) {
          verifiedFeasiblePoints++;
          assert.ok(
            y0 >= splitRes.enclosure[0]!.lo - 1e-9 && y0 <= splitRes.enclosure[0]!.hi + 1e-9,
            `y0=${y0} must be inside [${splitRes.enclosure[0]!.lo}, ${splitRes.enclosure[0]!.hi}]`,
          );
          assert.ok(
            y1 >= splitRes.enclosure[1]!.lo - 1e-9 && y1 <= splitRes.enclosure[1]!.hi + 1e-9,
            `y1=${y1} must be inside [${splitRes.enclosure[1]!.lo}, ${splitRes.enclosure[1]!.hi}]`,
          );
          assert.ok(
            y0 >= tightCpzBox[0]!.lo - 1e-9 && y0 <= tightCpzBox[0]!.hi + 1e-9,
            `y0=${y0} must be inside merged CPZ bounds`,
          );
        }
      }
    }
    assert.ok(verifiedFeasiblePoints > 100);
  });

  it("supports shrinkWrap, hyperplane slicing, and infeasible guard pruning", () => {
    // Linear CPZ with factor constraints A * α <= b and C * α == d
    const pz = PolynomialZonotope.fromBox([new Interval(-2, 2), new Interval(-2, 2)]);
    const cpz = ConstrainedPolynomialZonotope.fromPolynomialZonotope(pz)
      .intersectHalfspace([1, 1], 1.0) // x0 + x1 <= 1
      .intersectHyperplane([1, -1], 0.0); // x0 == x1 => 2*x0 <= 1 => x0 <= 0.5

    const wrapped = cpz.shrinkWrap();
    assert.strictEqual(wrapped.isFeasible(), true);
    const box = wrapped.toIntervalBox();
    assert.ok(box[0]!.lo >= -2 - 1e-9 && box[0]!.hi <= 0.5 + 1e-9, `got [${box[0]!.lo}, ${box[0]!.hi}]`);
    assert.ok(box[1]!.lo >= -2 - 1e-9 && box[1]!.hi <= 0.5 + 1e-9, `got [${box[1]!.lo}, ${box[1]!.hi}]`);

    // Contradictory guard x0 >= 1.5 (-x0 <= -1.5) must be pruned as infeasible
    const infeasibleRes = wrapped.intersectGuardWithDomainSplitting(
      { normal: [-1, 0], threshold: -1.5, operator: "<=" },
      { maxSplits: 3 },
    );
    assert.strictEqual(infeasibleRes.feasible, false);
    assert.strictEqual(infeasibleRes.subdomains.length, 0);
  });

  it("propagateHybridStepWithCpz integrates with HybridAutomaton, Picard dynamics, and nonlinear/linear guards", () => {
    // Automaton 1: nonlinear step map + linear guard (y1 >= 0.64) + linear reset
    const automaton1: HybridAutomaton = {
      modes: [
        {
          id: "nonlinear_mode",
          dynamics: (_t, y) => [
            TaylorModel.constant(0, y[0]!.numVars, y[0]!.domain),
            TaylorModel.constant(0, y[0]!.numVars, y[0]!.domain),
          ],
        },
        {
          id: "post_mode",
          dynamics: (_t, y) => [
            TaylorModel.constant(0, y[0]!.numVars, y[0]!.domain),
            TaylorModel.constant(0, y[0]!.numVars, y[0]!.domain),
          ],
        },
      ],
      transitions: [
        {
          id: "guard_y1_ge_064",
          sourceModeId: "nonlinear_mode",
          targetModeId: "post_mode",
          guard: (y) => y[1]!.scale(-1).addConstant(0.64),
          linearGuard: { normal: [0, -1], threshold: -0.64, operator: "<=" }, // y1 >= 0.64
          linearReset: {
            matrix: [
              [0.5, 0],
              [0, 0.5],
            ],
            offset: [1.0, 0.0],
          },
        },
      ],
    };

    const stepRes = propagateHybridStepWithCpz({
      automaton: automaton1,
      modeId: "nonlinear_mode",
      state: [new Interval(0, 1), new Interval(-0.02, 0.02)],
      dt: 0.1,
      maxSplits: 5,
      nonlinearStepMap: (cpz) => {
        // y0 = x0, y1 = x0^2 + x1
        const Q: number[][][] = [
          [
            [0, 0],
            [0, 0],
          ],
          [
            [1, 0],
            [0, 0],
          ],
        ];
        return cpz
          .linearMap([
            [1, 0],
            [0, 1],
          ])
          .exactAdd(cpz.quadraticMap(Q));
      },
    });

    assert.strictEqual(stepRes.modeInvariantFeasible, true);
    assert.strictEqual(stepRes.triggeredTransitions.length, 1);
    const tr = stepRes.triggeredTransitions[0]!;
    assert.strictEqual(tr.transitionId, "guard_y1_ge_064");
    assert.strictEqual(tr.targetModeId, "post_mode");
    assert.ok(tr.splitCount > 0, "should split sensitive factor across curved guard");
    // Since x0 >= 0 and x0^2 + x1 >= 0.64 with x1 <= 0.02 => x0 >= sqrt(0.62) ≈ 0.7874
    // Naive box enclosure gives x0 ∈ [0, 1]; CPZ splitting shrinks x0 lower bound above 0.7
    assert.ok(tr.preJumpEnclosure[0]!.lo > 0.7, `Expected tightened x0 lo > 0.7, got ${tr.preJumpEnclosure[0]!.lo}`);
    // Soundness: true trajectory at x0 = 0.8, x1 = 0 -> y = (0.8, 0.64) -> reset (1.4, 0.32)
    assert.ok(tr.preJumpEnclosure[0]!.lo <= 0.8 && 0.8 <= tr.preJumpEnclosure[0]!.hi);
    assert.ok(tr.postJumpEnclosure[0]!.lo <= 1.4 && 1.4 <= tr.postJumpEnclosure[0]!.hi);
    assert.ok(tr.postJumpEnclosure[1]!.lo <= 0.32 && 0.32 <= tr.postJumpEnclosure[1]!.hi);

    // Automaton 2: Picard dynamics dx0/dt = 1, dx1/dt = 2*x0 with nonlinear TaylorModel guard x0^2 - x1 <= 0.1
    const automaton2: HybridAutomaton = {
      modes: [
        {
          id: "ode_mode",
          dynamics: (_t, y) => [TaylorModel.constant(1.0, y[0]!.numVars, y[0]!.domain, y[0]!.order), y[0]!.scale(2.0)],
          invariants: [{ stateIndex: 0, min: -2, max: 5 }],
        },
        {
          id: "done_mode",
          dynamics: (_t, y) => [
            TaylorModel.constant(0, y[0]!.numVars, y[0]!.domain, y[0]!.order),
            TaylorModel.constant(0, y[0]!.numVars, y[0]!.domain, y[0]!.order),
          ],
        },
      ],
      transitions: [
        {
          id: "nl_guard",
          sourceModeId: "ode_mode",
          targetModeId: "done_mode",
          guard: (y) => y[0]!.mul(y[0]!).sub(y[1]!).addConstant(-0.1), // x0^2 - x1 <= 0.1
        },
      ],
    };

    const picardStep = propagateHybridStepWithCpz({
      automaton: automaton2,
      modeId: "ode_mode",
      state: [new Interval(0, 0.4), new Interval(0, 0.05)],
      dt: 0.25,
      order: 3,
      maxSplits: 4,
    });
    assert.strictEqual(picardStep.modeInvariantFeasible, true);
    assert.strictEqual(picardStep.triggeredTransitions.length, 1);
    // Exact trajectory from (x0_0=0.2, x1_0=0.02) at t=0.25: x0 = 0.45, x1 = 0.02 + 2*(0.2*0.25 + 0.5*0.25^2) = 0.1825
    const contBox = picardStep.continuousEnclosure;
    assert.ok(contBox[0]!.lo <= 0.45 + 1e-9 && contBox[0]!.hi >= 0.45 - 1e-9);
    assert.ok(contBox[1]!.lo <= 0.1825 + 1e-9 && contBox[1]!.hi >= 0.1825 - 1e-9);
  });
});

describe("VerificationProofCache", () => {
  it("caches by arenaFingerprint with hit/miss tracking and invalidates on arena modifications", () => {
    const cache = new VerificationProofCache();

    const { arena: arena1a, exprId: expr1a } = buildTestArena(2.5, 1.0);
    const { arena: arena1b, exprId: expr1b } = buildTestArena(2.5, 1.0);
    const { arena: arenaModified } = buildTestArena(3.0, 1.0);
    const { arena: arenaExtraVar } = buildTestArena(2.5, 1.0, true);

    const fp1a = VerificationProofCache.fingerprintArena(arena1a);
    const fp1b = VerificationProofCache.fingerprintArena(arena1b);
    const fpMod = VerificationProofCache.fingerprintArena(arenaModified);
    const fpExtra = VerificationProofCache.fingerprintArena(arenaExtraVar);

    assert.strictEqual(fp1a, fp1b, "Identical independently built arenas must share fingerprint");
    assert.notStrictEqual(fp1a, fpMod, "Modified equation literal must change fingerprint");
    assert.notStrictEqual(fp1a, fpExtra, "Extra variable must change fingerprint");
    assert.strictEqual(
      VerificationProofCache.fingerprintExpr(arena1a, expr1a),
      VerificationProofCache.fingerprintExpr(arena1b, expr1b),
    );

    let ic3ComputeCount = 0;
    const entry1 = cache.getOrCompute(fp1a, "ic3", () => {
      ic3ComputeCount++;
      return {
        status: "CERTIFIED_SAFE",
        invariantOrCertificate: "x <= 2.5*u + 1.0",
        smtLibWitness: "(assert (<= x (+ (* 2.5 u) 1.0)))",
        sosGramSummary: {
          degree: 2,
          maxResidual: 1e-11,
          minEigenvalue: 0.42,
          variables: ["x", "u"],
          gramMatrix: [
            [1.0, 0.2],
            [0.2, 0.5],
          ],
        },
        intervalEnclosures: [{ name: "x", lo: -1.5, hi: 3.5 }],
        rigor: "rigorous",
      };
    });

    assert.strictEqual(ic3ComputeCount, 1);
    assert.strictEqual(entry1.hitCount, 0);
    assert.strictEqual(entry1.status, "CERTIFIED_SAFE");

    // Identical arena (arena1b) -> cache HIT
    const entry2 = cache.getOrCompute(fp1b, "ic3", () => {
      ic3ComputeCount++;
      return {
        status: "FALSIFIED",
        invariantOrCertificate: "should not be computed",
      };
    });
    assert.strictEqual(ic3ComputeCount, 1, "Identical arena must hit cache without recomputing");
    assert.strictEqual(entry2.hitCount, 1);
    assert.strictEqual(entry2.invariantOrCertificate, "x <= 2.5*u + 1.0");

    // Different engine on same fingerprint -> cache MISS (isolated per engine)
    let sosComputeCount = 0;
    const sosEntry = cache.getOrCompute(fp1a, "sos_barrier", () => {
      sosComputeCount++;
      return {
        status: "UNSAT",
        invariantOrCertificate: "B(x) = 1.0 - x^2 >= 0",
        sosGramSummary: { degree: 2, minEigenvalue: 0.15 },
        rigor: "float-sound",
      };
    });
    assert.strictEqual(sosComputeCount, 1);
    assert.strictEqual(sosEntry.hitCount, 0);

    // Modified arena -> cache MISS
    const entryMod = cache.getOrCompute(fpMod, "ic3", () => {
      ic3ComputeCount++;
      return {
        status: "CERTIFIED_SAFE",
        invariantOrCertificate: "x <= 3.0*u + 1.0",
        rigor: "rigorous",
      };
    });
    assert.strictEqual(ic3ComputeCount, 2, "Modified arena must trigger cache miss");
    assert.strictEqual(entryMod.hitCount, 0);

    // Invalidate fpMod and verify recomputation
    assert.strictEqual(cache.invalidate(fpMod), 1);
    assert.strictEqual(cache.has(fpMod, "ic3"), false);
    const entryModRecomputed = cache.getOrCompute(fpMod, "ic3", () => {
      ic3ComputeCount++;
      return {
        status: "CERTIFIED_SAFE",
        invariantOrCertificate: "x <= 3.0*u + 1.0 (recomputed)",
        rigor: "rigorous",
      };
    });
    assert.strictEqual(ic3ComputeCount, 3);
    assert.strictEqual(entryModRecomputed.hitCount, 0);
  });

  it("supports JSON round-trip and exports ProofManifestItem[] compatible with ProofManifestGenerator", () => {
    const cache = new VerificationProofCache();
    const contentHash = VerificationProofCache.hashContent("model SafeTank equation der(h) = -0.1*h; end SafeTank;");

    cache.getOrCompute(contentHash, "cpz_reachability", () => ({
      status: "CERTIFIED_SAFE",
      invariantOrCertificate: "h(t) in [0.1, 4.9] for t in [0, 10]",
      smtLibWitness: "(check-sat) ; unsat",
      sosGramSummary: { degree: 4, maxResidual: 2.5e-12, minEigenvalue: 0.08 },
      intervalEnclosures: [{ name: "h", lo: 0.1, hi: 4.9 }],
      rigor: "float-sound",
      identifier: "Modelica::SafeTank::Reachability",
    }));

    // Round-trip via JSON string
    const jsonStr = JSON.stringify(cache);
    const restored = VerificationProofCache.fromJSON(jsonStr);

    assert.strictEqual(restored.size, 1);
    const peeked = restored.peek(contentHash, "cpz_reachability");
    assert.ok(peeked);
    assert.strictEqual(peeked.invariantOrCertificate, "h(t) in [0.1, 4.9] for t in [0, 10]");
    assert.strictEqual(peeked.smtLibWitness, "(check-sat) ; unsat");
    assert.deepStrictEqual(peeked.intervalEnclosures, [{ name: "h", lo: 0.1, hi: 4.9 }]);
    assert.deepStrictEqual(peeked.sosGramSummary, { degree: 4, maxResidual: 2.5e-12, minEigenvalue: 0.08 });

    // Cache hit on restored instance must not invoke computeFn
    let recomputed = false;
    const hitEntry = restored.getOrCompute(contentHash, "cpz_reachability", () => {
      recomputed = true;
      return { status: "FALSIFIED", invariantOrCertificate: "unexpected" };
    });
    assert.strictEqual(recomputed, false);
    assert.strictEqual(hitEntry.hitCount, 1);

    // Export ProofManifestItem[] and verify cryptographic ProofManifest
    const items = restored.exportWitnessItems();
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0]!.domain, "formal_proof");
    assert.strictEqual(items[0]!.identifier, "Modelica::SafeTank::Reachability");
    assert.strictEqual(items[0]!.verificationStatus, "CERTIFIED_SAFE");
    assert.strictEqual(items[0]!.sha256.length, 64);

    const manifest = ProofManifestGenerator.generateManifest(items, "abc123def456");
    assert.strictEqual(manifest.isCertifiedCompliant, true);
    const verification = ProofManifestGenerator.verifyManifest(manifest);
    assert.strictEqual(verification.isValid, true);
  });
});
