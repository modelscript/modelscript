// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, DAEBuilder, EqKind, UnaryOp, Variability, VarType } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  verifyModelicaGroebnerAlgebraicLoop,
  verifyModelicaInitInterpolantRepair,
  verifyModelicaLyapunovLmi,
  verifyModelicaNnSurrogateSafety,
  verifyModelicaNonlinearFlowpipe,
  verifyModelicaNonlinearReachLints,
  verifyModelicaPassivity,
  verifyModelicaPboxUncertainty,
  verifyModelicaStochasticBarrier,
  verifyModelicaSturmSingularity,
} from "../src/formal/nonlinear-reach-lints.js";

function expect(actual: unknown) {
  return {
    toBe: (expected: unknown) => assert.strictEqual(actual, expected),
    toEqual: (expected: unknown) => assert.deepStrictEqual(actual, expected),
    toBeDefined: () => assert.notStrictEqual(actual, undefined),
    toBeGreaterThan: (n: number) => assert.ok(typeof actual === "number" && actual > n, `${String(actual)} > ${n}`),
    toBeGreaterThanOrEqual: (n: number) =>
      assert.ok(typeof actual === "number" && actual >= n, `${String(actual)} >= ${n}`),
    toContain: (sub: unknown) => {
      if (typeof actual === "string") assert.ok(actual.includes(String(sub)), `${actual} contains ${String(sub)}`);
      else if (Array.isArray(actual)) assert.ok(actual.includes(sub), `array contains ${String(sub)}`);
      else assert.fail(`Unsupported toContain target: ${typeof actual}`);
    },
  };
}

describe("Modelica Nonlinear Reachability, Stochastic, Passivity, Algebraic & Repair Lints (M7818–M7826)", () => {
  // -------------------------------------------------------------------------
  // M7818: Stochastic Barrier Certificate
  // -------------------------------------------------------------------------
  describe("M7818 (FORMAL_STOCHASTIC_BARRIER_BREACH)", () => {
    it("certifies safe noisy damped diffusion within [min, max] bounds", () => {
      const src = `
        model SafeNoisyDamper
          Real x(min = -2.0, max = 2.0, start = 0.05);
          Real w; // @Noise(0.05)
          annotation(__modelscript(stochastic(horizon=2.0, riskTolerance=0.05)));
        equation
          der(x) = -3.0 * x + w;
        end SafeNoisyDamper;
      `;
      const diags = verifyModelicaStochasticBarrier(src);
      expect(diags).toEqual([]);
    });

    it("flags M7818 when noise or unstable drift violates exit probability tolerance", () => {
      const highNoiseSrc = `
        model HighNoiseSystem
          Real x(min = -1.0, max = 1.0, start = 0.2);
          Real w; // @Noise(0.8)
          annotation(__modelscript(stochastic(horizon=2.0, riskTolerance=0.05)));
        equation
          der(x) = -0.5 * x + w;
        end HighNoiseSystem;
      `;
      const diags = verifyModelicaStochasticBarrier(highNoiseSrc);
      expect(diags.length).toBeGreaterThanOrEqual(1);
      expect(diags[0]!.code).toBe(7818);
      expect(diags[0]!.severity).toBe("warning");
      expect(diags[0]!.message).toContain("'x'");

      const unstableSrc = `
        model UnstableStochastic
          Real x(min = -2.0, max = 2.0, start = 0.1);
          Real w; // @Noise(0.05)
        equation
          der(x) = 1.5 * x + w;
        end UnstableStochastic;
      `;
      const unstableDiags = verifyModelicaStochasticBarrier(unstableSrc);
      expect(unstableDiags.some((d) => d.code === 7818)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // M7819: Epistemic/Aleatory P-Box Uncertainty Violation
  // -------------------------------------------------------------------------
  describe("M7819 (FORMAL_PBOX_UNCERTAINTY_VIOLATION)", () => {
    it("passes when epistemic+aleatory P-box propagation satisfies min/max and assert bounds", () => {
      const src = `
        model SafePboxCircuit
          parameter Real R = 10.0; // @Normal([9.8, 10.2], [0.1, 0.2])
          parameter Real I = 2.0; // @Uniform(1.9, 2.1)
          Real V(min = 10.0, max = 30.0);
        equation
          V = R * I;
          assert(V <= 30.0, "Voltage within safe limits");
        end SafePboxCircuit;
      `;
      const diags = verifyModelicaPboxUncertainty(src);
      expect(diags).toEqual([]);
    });

    it("flags M7819 when P-box propagation breaches variable bounds or assert", () => {
      const src = `
        model UnsafePboxLoad
          parameter Real F = 100.0; // @Normal([95.0, 105.0], [5.0, 8.0])
          parameter Real A = 2.0; // @Uniform(1.8, 2.2)
          Real stress(min = 0.0, max = 52.0);
        equation
          stress = F / A;
          assert(stress <= 52.0, "Stress exceeds limit");
        end UnsafePboxLoad;
      `;
      const diags = verifyModelicaPboxUncertainty(src);
      expect(diags.length).toBeGreaterThanOrEqual(1);
      expect(diags.every((d) => d.code === 7819)).toBe(true);
      expect(diags.some((d) => d.message.includes("stress") || d.message.includes("assertion"))).toBe(true);
    });

    it("propagates P-boxes through DAEBuilder arena ODE flowpipe when arena is provided", () => {
      const src = `
        model ArenaPboxDecay
          parameter Real k = 1.0; // @Uniform(0.8, 1.2)
          Real x(min = 0.0, max = 0.5, start = 1.0); // @Uniform(0.9, 1.1)
        equation
          der(x) = -k * x;
        end ArenaPboxDecay;
      `;
      const arena = new DAEBuilder();
      arena.addVariable("x", VarType.Real, Variability.Continuous, 0, 1.0);
      arena.addVariable("der(x)", VarType.Real, Variability.Continuous, 0, 0.0);
      arena.addVariable("k", VarType.Real, Variability.Parameter, 0, 1.0);
      const xExpr = arena.addNameExpr("x");
      arena.addEquation(
        EqKind.Simple,
        arena.addDerExpr(xExpr),
        arena.addUnaryExpr(UnaryOp.Negate, arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("k"), xExpr)),
      );

      const diags = verifyModelicaPboxUncertainty(src, arena);
      expect(diags.some((d) => d.code === 7819 && d.message.includes("x"))).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // M7820: Nonlinear Polynomial-Zonotope / Taylor-Model Flowpipe
  // -------------------------------------------------------------------------
  describe("M7820 (FORMAL_NONLINEAR_FLOWPIPE_PZ)", () => {
    it("certifies safe nonlinear polynomial ODE flowpipe within declared bounds", () => {
      const src = `
        model SafeNonlinearDecay
          Real x(min = -0.1, max = 1.2, start = 1.0); // @InitInterval(0.9, 1.05)
          annotation(__modelscript(horizon=1.0, dt=0.05));
        equation
          der(x) = -x - 0.5 * x^3;
        end SafeNonlinearDecay;
      `;
      const diags = verifyModelicaNonlinearFlowpipe(src);
      expect(diags).toEqual([]);
    });

    it("flags M7820 when nonlinear flowpipe breaches declared max or min bound", () => {
      const src = `
        model UnsafeQuadraticGrowth
          Real x(min = 0.0, max = 1.5, start = 1.0); // @InitInterval(0.95, 1.05)
          annotation(__modelscript(horizon=1.0, dt=0.05));
        equation
          der(x) = 0.8 * x + 0.5 * x^2;
        end UnsafeQuadraticGrowth;
      `;
      const diags = verifyModelicaNonlinearFlowpipe(src);
      expect(diags.length).toBeGreaterThanOrEqual(1);
      expect(diags[0]!.code).toBe(7820);
      expect(diags[0]!.message).toContain("'x'");
      expect(diags[0]!.message).toContain("PZ final tube");
    });
  });

  // -------------------------------------------------------------------------
  // M7821: Sturm Real-Root Singularity Certification
  // -------------------------------------------------------------------------
  describe("M7821 (FORMAL_STURM_POLYNOMIAL_SINGULARITY)", () => {
    it("passes when denominator has no real roots and sqrt radicand stays non-negative in [min, max]", () => {
      const src = `
        model SafePolynomialDomain
          Real x(min = 2.0, max = 5.0);
          Real y;
          Real z;
        equation
          y = 1.0 / (x^2 + 1.0);
          z = sqrt(x^2 - 4.0);
        end SafePolynomialDomain;
      `;
      const diags = verifyModelicaSturmSingularity(src);
      expect(diags).toEqual([]);
    });

    it("flags M7821 when Sturm isolates real roots of denominator or negative sqrt interval inside [min, max]", () => {
      const src = `
        model SingularPolyModel
          Real x(min = -1.0, max = 3.0);
          Real y;
          Real z;
        equation
          y = 1.0 / (x^2 - 4.0);
          z = sqrt(x^2 - 1.0);
        end SingularPolyModel;
      `;
      const diags = verifyModelicaSturmSingularity(src);
      expect(diags.length).toBe(2);
      expect(diags.every((d) => d.code === 7821 && d.severity === "error")).toBe(true);
      expect(diags[0]!.message).toContain("2");
      expect(diags[1]!.message).toContain("sqrt");
    });
  });

  // -------------------------------------------------------------------------
  // M7822: Gröbner Basis Algebraic Loop Analysis
  // -------------------------------------------------------------------------
  describe("M7822 (FORMAL_GROEBNER_ALGEBRAIC_LOOP)", () => {
    it("passes for uniquely solvable coupled polynomial algebraic equations", () => {
      const src = `
        model UniqueAlgebraicLoop
          Real x;
          Real y;
        equation
          x + y = 5.0;
          x - y = 1.0;
        end UniqueAlgebraicLoop;
      `;
      const diags = verifyModelicaGroebnerAlgebraicLoop(src);
      expect(diags).toEqual([]);
    });

    it("flags M7822 for inconsistent loops (1 in G) and multiple competing real roots", () => {
      const inconsistentSrc = `
        model InconsistentLoop
          Real x;
          Real y;
        equation
          x + y = 2.0;
          x + y = 5.0;
        end InconsistentLoop;
      `;
      const incDiags = verifyModelicaGroebnerAlgebraicLoop(inconsistentSrc);
      expect(incDiags.length).toBe(1);
      expect(incDiags[0]!.code).toBe(7822);
      expect(incDiags[0]!.message).toContain("Gröbner");

      const multiRootSrc = `
        model MultiRootLoop
          Real x;
          Real y;
        equation
          x^2 + y^2 = 1.0;
          x - y = 0.0;
        end MultiRootLoop;
      `;
      const multiDiags = verifyModelicaGroebnerAlgebraicLoop(multiRootSrc);
      expect(multiDiags.length).toBe(1);
      expect(multiDiags[0]!.code).toBe(7822);
      expect(multiDiags[0]!.message).toContain("multiple competing real roots");
    });
  });

  // -------------------------------------------------------------------------
  // M7823: Neural / Surrogate Controller Safety Reachability
  // -------------------------------------------------------------------------
  describe("M7823 (FORMAL_NN_SURROGATE_SAFETY)", () => {
    it("certifies safe ReLU surrogate controller and PWL lookup table bounds", () => {
      const src = `
        model SafeNnController
          Real ctrlTable[3, 2] = {{0.0, 1.0}, {1.0, 2.0}, {2.0, 1.5}}; // @Surrogate
          annotation(__modelscript(neural(
            name="SafeReLU",
            layers=[
              {"W": [[1.0], [-1.0]], "b": [0.0, 0.0], "activation": "relu"},
              {"W": [[0.5, 0.5]], "b": [0.0], "activation": "linear"}
            ],
            inputBounds=[[-2.0, 2.0]],
            outputBounds=[{"min": 0.0, "max": 2.0}]
          )));
        end SafeNnController;
      `;
      const diags = verifyModelicaNnSurrogateSafety(src);
      expect(diags).toEqual([]);
    });

    it("flags M7823 when CROWN/StarSet NN or PWL surrogate exceeds output safety bounds", () => {
      const src = `
        model UnsafeNnAndPwl
          Real pwlCtrl(min = 0.0, max = 3.0)[3, 2] = {{0.0, 1.0}, {1.0, 4.5}, {2.0, 2.0}}; // @Surrogate
          annotation(__modelscript(neural(
            name="HighGainNN",
            layers=[
              {"W": [[2.0]], "b": [1.0], "activation": "relu"},
              {"W": [[3.0]], "b": [0.0], "activation": "linear"}
            ],
            inputBounds=[[-1.0, 2.0]],
            outputBounds=[{"min": 0.0, "max": 5.0}]
          )));
        end UnsafeNnAndPwl;
      `;
      const diags = verifyModelicaNnSurrogateSafety(src);
      expect(diags.length).toBe(2);
      expect(diags.every((d) => d.code === 7823 && d.severity === "error")).toBe(true);
    });

    it("verifies closed-loop NN controller coupled to discrete-time plant", () => {
      const unsafeClosedLoop = `
        model UnsafeClosedLoopNn
          annotation(__modelscript(neural(
            name="UnstableLoopCtrl",
            layers=[
              {"W": [[1.0]], "b": [0.0], "activation": "relu"},
              {"W": [[2.0]], "b": [0.0], "activation": "linear"}
            ],
            inputBounds=[[0.5, 1.0]],
            Ad=[[1.0]],
            Bd=[[1.0]],
            horizonSteps=4,
            safeStateBounds=[{"stateIndex": 0, "min": -2.0, "max": 3.0}]
          )));
        end UnsafeClosedLoopNn;
      `;
      const diags = verifyModelicaNnSurrogateSafety(unsafeClosedLoop);
      expect(diags.length).toBe(1);
      expect(diags[0]!.code).toBe(7823);
    });
  });

  // -------------------------------------------------------------------------
  // M7824: SDP Lyapunov LMI Stability Certificate
  // -------------------------------------------------------------------------
  describe("M7824 (FORMAL_LYAPUNOV_LMI_UNSTABLE)", () => {
    it("certifies Hurwitz linear and locally stable nonlinear ODE systems via SDP", () => {
      const src = `
        model StableLinear2D
          Real x1(start = 0.0);
          Real x2(start = 0.0);
        equation
          der(x1) = -2.0 * x1 + 0.5 * x2;
          der(x2) = -3.0 * x2;
        end StableLinear2D;
      `;
      const diags = verifyModelicaLyapunovLmi(src);
      expect(diags).toEqual([]);
    });

    it("flags M7824 when linearized Jacobian has unstable or undamped eigenvalues", () => {
      const unstableSrc = `
        model UnstablePlant
          Real x1(start = 0.0);
          Real x2(start = 0.0);
        equation
          der(x1) = 0.5 * x1 + x2;
          der(x2) = -2.0 * x2;
        end UnstablePlant;
      `;
      const diags = verifyModelicaLyapunovLmi(unstableSrc);
      expect(diags.length).toBe(1);
      expect(diags[0]!.code).toBe(7824);
      expect(diags[0]!.severity).toBe("warning");

      const undampedSrc = `
        model UndampedOscillator
          Real x(start = 0.0);
          Real v(start = 0.0);
        equation
          der(x) = v;
          der(v) = -x;
        end UndampedOscillator;
      `;
      const undampedDiags = verifyModelicaLyapunovLmi(undampedSrc);
      expect(undampedDiags.length).toBe(1);
      expect(undampedDiags[0]!.code).toBe(7824);
    });
  });

  // -------------------------------------------------------------------------
  // M7825: Frequency-Domain Passivity & Positive-Realness
  // -------------------------------------------------------------------------
  describe("M7825 (FORMAL_PASSIVITY_VIOLATION)", () => {
    it("passes for passive S-parameter (sigma_max <= 1) and positive-real immittance (Re(Y) >= 0)", () => {
      const src = `
        model PassiveMacromodel
          annotation(__modelscript(passivity(
            id="PassiveLine",
            kind="scattering",
            frequenciesHz=[1e6, 1e7, 1e8],
            values=[0.42, 0.78, 0.95]
          )));
        end PassiveMacromodel;
      `;
      const diags = verifyModelicaPassivity(src);
      expect(diags).toEqual([]);
    });

    it("flags M7825 when sigma_max(S) > 1 or Re(Y) < 0", () => {
      const activeScattering = `
        model NonPassiveSParam
          annotation(__modelscript(passivity(
            id="ActiveSParam",
            kind="scattering",
            frequenciesHz=[1e6, 5e7, 1e8],
            values=[0.85, 1.18, 0.92]
          )));
        end NonPassiveSParam;
      `;
      const sDiags = verifyModelicaPassivity(activeScattering);
      expect(sDiags.length).toBe(1);
      expect(sDiags[0]!.code).toBe(7825);
      expect(sDiags[0]!.severity).toBe("error");
      expect(sDiags[0]!.message).toContain("sigma_max(S)");

      const activeAdmittance = `
        model NonPassiveAdmittance
          parameter Real ReY[3, 2] = {{1e5, 0.25}, {1e6, -0.04}, {1e7, 0.12}}; // @Passivity(kind="immittance")
        end NonPassiveAdmittance;
      `;
      const yDiags = verifyModelicaPassivity(activeAdmittance);
      expect(yDiags.length).toBe(1);
      expect(yDiags[0]!.code).toBe(7825);
      expect(yDiags[0]!.message).toContain("Re(Y)");
    });
  });

  // -------------------------------------------------------------------------
  // M7826: Craig Interpolant Conflict & CEGIS Repair
  // -------------------------------------------------------------------------
  describe("M7826 (FORMAL_INIT_INTERPOLANT_REPAIR)", () => {
    it("passes when initial equations and declared variable bounds are mutually consistent", () => {
      const src = `
        model ConsistentInit
          Real x(min = 0.0, max = 5.0);
          Real y(min = 0.0, max = 5.0);
        initial equation
          x + y = 6.0;
          x - y = 2.0;
        end ConsistentInit;
      `;
      const diags = verifyModelicaInitInterpolantRepair(src);
      expect(diags).toEqual([]);
    });

    it("flags M7826 with Craig interpolant explanation and CEGIS repair hint on conflicting initialization", () => {
      const fixedConflictSrc = `
        model ConflictingFixedStart
          Real x(min = 0.0, max = 10.0, start = 2.0, fixed = true);
        initial equation
          x = 6.0;
        end ConflictingFixedStart;
      `;
      const diags1 = verifyModelicaInitInterpolantRepair(fixedConflictSrc);
      expect(diags1.length).toBe(1);
      expect(diags1[0]!.code).toBe(7826);
      expect(diags1[0]!.severity).toBe("info");
      expect(diags1[0]!.message).toContain("interpolant");
      expect(diags1[0]!.message).toContain("suggested repair: x=6");

      const paramConflictSrc = `
        model ConflictingBoundsAndInit
          parameter Real target = 10.0;
          Real x(min = 0.0, max = 4.0);
          Real y(min = 0.0, max = 3.0);
        initial equation
          x + y = target;
        end ConflictingBoundsAndInit;
      `;
      const diags2 = verifyModelicaInitInterpolantRepair(paramConflictSrc);
      expect(diags2.length).toBe(1);
      expect(diags2[0]!.code).toBe(7826);
      expect(diags2[0]!.message).toContain("interpolant");
      expect(diags2[0]!.message).toContain("suggested repair:");
    });
  });

  // -------------------------------------------------------------------------
  // Unified Runner (M7818–M7826)
  // -------------------------------------------------------------------------
  describe("verifyModelicaNonlinearReachLints unified entrypoint", () => {
    it("runs all 9 checks and aggregates diagnostics cleanly", () => {
      const combinedSrc = `
        model CleanSystem
          Real x(min = -5.0, max = 5.0, start = 0.0);
          Real y(min = -5.0, max = 5.0, start = 0.0);
        initial equation
          x = 0.0;
          y = 0.0;
        equation
          der(x) = -2.0 * x;
          der(y) = -3.0 * y;
        end CleanSystem;
      `;
      expect(verifyModelicaNonlinearReachLints(combinedSrc)).toEqual([]);

      const multiFaultSrc = `
        model MultiFaultSystem
          Real x(min = 0.0, max = 3.0, start = 1.0, fixed = true);
          Real z;
        initial equation
          x = 2.0;
        equation
          der(x) = 1.5 * x;
          z = 1.0 / (x - 2.0);
        end MultiFaultSystem;
      `;
      const diags = verifyModelicaNonlinearReachLints(multiFaultSrc);
      const codes = new Set(diags.map((d) => d.code));
      expect(codes.has(7820)).toBe(true); // unstable growth breaches max=3.0
      expect(codes.has(7821)).toBe(true); // 1 / (x - 2) root at x=2 in [0, 3]
      expect(codes.has(7824)).toBe(true); // der(x) = 0.5 * x unstable Lyapunov LMI
      expect(codes.has(7826)).toBe(true); // x(start=1, fixed=true) conflicts with initial eq x=2
    });
  });
});
