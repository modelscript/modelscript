// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, Causality, DAEBuilder, EqKind, ExprKind, Variability, VarType } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  verifyModelicaAdvancedAiLints,
  verifyModelicaArraySegmentCoverage,
  verifyModelicaExternalObjectTypestate,
  verifyModelicaExternalTaintOverflow,
  verifyModelicaFloatPrecision,
  verifyModelicaFloatSpecialValues,
  verifyModelicaLoopStrideCongruence,
  verifyModelicaParameterIdentifiability,
  verifyModelicaTvpiInvariants,
} from "../src/formal/advanced-ai-lints.js";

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

describe("Modelica Advanced Abstract Interpretation & Formal Lints (M7810–M7817)", () => {
  // ---------------------------------------------------------------------------
  // M7810: FloatErrorDomain — Catastrophic cancellation & precision hazard
  // ---------------------------------------------------------------------------
  describe("M7810: FloatErrorDomain precision & cancellation", () => {
    it("flags catastrophic cancellation in large overlapping interval subtraction and float32 precision loss", () => {
      const badOverlapSrc = `
        model CancelOverlap
          Real x(min = 1000000.0, max = 1000001.0);
          Real y(min = 1000000.0, max = 1000001.0);
          Real diff;
        equation
          diff = x - y;
        end CancelOverlap;
      `;
      const diags = verifyModelicaFloatPrecision(badOverlapSrc);
      expect(diags.some((d) => d.code === 7810)).toBe(true);

      const badFloat32Algo = `
        function Float32Cancel
          output Real y;
          Real tmp;
        algorithm
          // float32
          tmp := 1.0e7 + 0.1;
          y := tmp - 1.0e7;
        end Float32Cancel;
      `;
      const f32Diags = verifyModelicaFloatPrecision(badFloat32Algo);
      expect(f32Diags.some((d) => d.code === 7810)).toBe(true);
    });

    it("does not flag well-conditioned subtractions", () => {
      const cleanSrc = `
        model CleanDiff
          Real a(min = 10.0, max = 12.0);
          Real b(min = 1.0, max = 2.0);
          Real c;
          Real centered(min = -1.0, max = 1.0);
          Real shifted;
        equation
          c = a - b;
          shifted = centered - 0.5;
        end CleanDiff;
      `;
      const diags = verifyModelicaFloatPrecision(cleanSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // M7811: FloatErrorDomain — IEEE-754 special values (NaN / Inf / subnormal)
  // ---------------------------------------------------------------------------
  describe("M7811: FloatErrorDomain NaN, Inf, and subnormal hazards", () => {
    it("detects division-by-zero Inf, negative sqrt NaN, float32 overflow, and subnormal flush risk", () => {
      const specialSrc = `
        model SpecialHazards
          Real denom(min = -1.0, max = 1.0);
          Real negVal(min = -4.0, max = 2.0);
          Real inv;
          Real root;
          Real tiny;
        equation
          inv = 10.0 / denom;
          root = sqrt(negVal);
          tiny = 1.0e-200 * 1.0e-120;
        end SpecialHazards;
      `;
      const diags = verifyModelicaFloatSpecialValues(specialSrc);
      expect(diags.filter((d) => d.code === 7811).length).toBeGreaterThanOrEqual(3);

      const f32OverflowSrc = `
        function Float32Overflow
          output Real y;
        algorithm
          // float32
          y := 1.0e20 * 1.0e20;
        end Float32Overflow;
      `;
      const ovDiags = verifyModelicaFloatSpecialValues(f32OverflowSrc);
      expect(ovDiags.some((d) => d.code === 7811 && d.message.includes("overflow"))).toBe(true);
    });

    it("passes bounded positive division and normal-range arithmetic cleanly", () => {
      const cleanSrc = `
        model SafeMath
          Real denom(min = 1.0, max = 5.0);
          Real pos(min = 1.0, max = 16.0);
          Real q;
          Real r;
        equation
          q = 10.0 / denom;
          r = sqrt(pos);
        end SafeMath;
      `;
      const diags = verifyModelicaFloatSpecialValues(cleanSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // M7812: analyzeIdentifiability — Structural & local parameter identifiability
  // ---------------------------------------------------------------------------
  describe("M7812: analyzeIdentifiability parameter collinearity & rank deficiency", () => {
    it("flags collinear gain product y = k1 * k2 * u and collinear ODE rates", () => {
      const collinearGainSrc = `
        model UnidentifiableGain
          parameter Real k1(fixed = false, start = 2.0);
          parameter Real k2(fixed = false, start = 3.0);
          input Real u;
          output Real y;
        equation
          y = k1 * k2 * u;
        end UnidentifiableGain;
      `;
      const gainDiags = verifyModelicaParameterIdentifiability(collinearGainSrc);
      expect(gainDiags.some((d) => d.code === 7812 && d.message.includes("k1"))).toBe(true);
      expect(gainDiags.some((d) => d.code === 7812 && d.message.includes("k2"))).toBe(true);

      const collinearOdeSrc = `
        model CollinearDecay
          parameter Real a(fixed = false, start = 1.0);
          parameter Real b(fixed = false, start = 2.0);
          Real x(start = 1.0);
          output Real y;
        equation
          der(x) = -(a + b) * x;
          y = x;
        end CollinearDecay;
      `;
      const odeDiags = verifyModelicaParameterIdentifiability(collinearOdeSrc);
      expect(odeDiags.some((d) => d.code === 7812)).toBe(true);
    });

    it("passes identifiable ODE parameters with linearly independent sensitivities", () => {
      const identifiableSrc = `
        model IdentifiableRC
          parameter Real k(fixed = false, start = 1.0);
          parameter Real b(fixed = false, start = 2.0);
          Real x(start = 1.0);
          output Real y;
        equation
          der(x) = -k * x + b;
          y = x;
        end IdentifiableRC;
      `;
      const diags = verifyModelicaParameterIdentifiability(identifiableSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // M7813: TypestateDomain — ExternalObject lifecycle verification
  // ---------------------------------------------------------------------------
  describe("M7813: TypestateDomain ExternalObject lifecycle", () => {
    it("detects use-before-construct, double-destroy, and leaked ExternalObject handles", () => {
      const badLifecycleSrc = `
        class MyHandle
          extends ExternalObject;
        end MyHandle;

        function BadLifecycle
          input Boolean cond;
          output Real y;
          MyHandle h1;
          MyHandle h2;
          MyHandle h3;
        algorithm
          // 1. Use before construct on h1
          y := readHandle(h1);
          // 2. Construct and double-destroy on h2
          h2 := MyHandle.constructor("a");
          MyHandle.destructor(h2);
          MyHandle.destructor(h2);
          // 3. Construct h3 without destructor -> leak on exit
          h3 := MyHandle.constructor("b");
          if cond then
            y := y + 1.0;
          end if;
        end BadLifecycle;
      `;
      const diags = verifyModelicaExternalObjectTypestate(badLifecycleSrc);
      expect(
        diags.some((d) => d.code === 7813 && d.message.includes("h1") && d.message.includes("use-before-construct")),
      ).toBe(true);
      expect(
        diags.some((d) => d.code === 7813 && d.message.includes("h2") && d.message.includes("double-destroy")),
      ).toBe(true);
      expect(diags.some((d) => d.code === 7813 && d.message.includes("h3") && d.message.includes("leak"))).toBe(true);
    });

    it("passes well-formed construct -> use -> destroy lifecycle cleanly", () => {
      const cleanSrc = `
        class MyHandle
          extends ExternalObject;
        end MyHandle;

        function CleanLifecycle
          output Real y;
          MyHandle h;
        algorithm
          h := MyHandle.constructor("ok");
          y := readHandle(h);
          MyHandle.destructor(h);
        end CleanLifecycle;
      `;
      const diags = verifyModelicaExternalObjectTypestate(cleanSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // M7814: TaintDomain + BindCVerifier — Untrusted input to array / external "C"
  // ---------------------------------------------------------------------------
  describe("M7814: TaintDomain + BindCVerifier external & array subscript taint", () => {
    it("flags unclamped input flowing into array subscripts and external C size/pointer args", () => {
      const badTaintSrc = `
        function UnsafeArrayAndC
          input Integer idx;
          input Real arr[10];
          output Real y;
          Integer k;
        algorithm
          k := idx + 1;
          y := arr[k];
        end UnsafeArrayAndC;

        function UnsafeExternalC
          input Real buf[:];
          input Integer count;
          output Real total;
        external "C" total = c_sum_buffer(buf, count);
        end UnsafeExternalC;
      `;
      const diags = verifyModelicaExternalTaintOverflow(badTaintSrc);
      expect(diags.some((d) => d.code === 7814 && d.message.includes("arr"))).toBe(true);
      expect(diags.some((d) => d.code === 7814 && d.message.includes("c_sum_buffer"))).toBe(true);
    });

    it("passes bounds-clamped inputs and bounded external C parameters cleanly", () => {
      const cleanTaintSrc = `
        function SafeArrayAndC
          input Integer idx;
          input Real arr[10];
          output Real y;
          Integer safeIdx;
        algorithm
          if idx >= 1 and idx <= 10 then
            y := arr[idx];
          else
            safeIdx := min(max(idx, 1), 10);
            y := arr[safeIdx];
          end if;
        end SafeArrayAndC;

        function SafeExternalC
          input Real buf[10];
          input Integer count(min = 1, max = 10);
          output Real total;
        external "C" total = c_sum_buffer(buf, count);
        end SafeExternalC;
      `;
      const diags = verifyModelicaExternalTaintOverflow(cleanTaintSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // M7815: ArraySegmentState — Symbolic & concrete array slice coverage
  // ---------------------------------------------------------------------------
  describe("M7815: ArraySegmentState array slice gaps & overlapping double-definitions", () => {
    it("detects uninitialized gaps and overlapping slices in concrete and symbolic arrays", () => {
      const badConcreteSrc = `
        model BadSlices
          Real x[10];
        equation
          for i in 1:6 loop
            x[i] = 1.0;
          end for;
          for i in 5:8 loop
            x[i] = 2.0;
          end for;
        end BadSlices;
      `;
      const cDiags = verifyModelicaArraySegmentCoverage(badConcreteSrc);
      expect(cDiags.some((d) => d.code === 7815 && d.message.includes("overlapping"))).toBe(true);
      expect(cDiags.some((d) => d.code === 7815 && d.message.includes("gap"))).toBe(true);

      const badSymbolicSrc = `
        model BadSymbolicSlices
          parameter Integer k;
          parameter Integer m;
          parameter Integer n;
          Real a[n];
          Real b[n];
        equation
          a[1:k] = zeros(k);
          a[k:n] = ones(n - k + 1);
          b[1:m] = zeros(m);
        end BadSymbolicSlices;
      `;
      const sDiags = verifyModelicaArraySegmentCoverage(badSymbolicSrc);
      expect(
        sDiags.some((d) => d.code === 7815 && d.message.includes("'a'") && d.message.includes("overlapping")),
      ).toBe(true);
      expect(
        sDiags.some((d) => d.code === 7815 && d.message.includes("'b'") && d.message.includes("uninitialized")),
      ).toBe(true);
    });

    it("passes exact contiguous partitions x[1:k] + x[k+1:n] cleanly", () => {
      const cleanSrc = `
        model ExactPartition
          parameter Integer k;
          parameter Integer n;
          Real x[n];
          Real y[6];
        equation
          x[1:k] = zeros(k);
          x[k+1:n] = ones(n - k);
          for i in 1:3 loop
            y[i] = 1.0;
          end for;
          for i in 4:6 loop
            y[i] = 2.0;
          end for;
        end ExactPartition;
      `;
      const diags = verifyModelicaArraySegmentCoverage(cleanSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // M7816: CongruenceDomain — Strided loop congruence & unreachable guards
  // ---------------------------------------------------------------------------
  describe("M7816: CongruenceDomain strided loop alignment & unreachable guards", () => {
    it("detects stride-misaligned upper bounds and unreachable index guards", () => {
      const badLoopSrc = `
        function BadStride
          output Integer acc;
          Integer j;
        algorithm
          acc := 0;
          for i in 1:2:10 loop
            if i == 4 then
              acc := acc + 100;
            end if;
            j := 2 * i;
            if j == 3 then
              acc := acc + 1;
            end if;
          end for;
        end BadStride;
      `;
      const diags = verifyModelicaLoopStrideCongruence(badLoopSrc);
      expect(diags.some((d) => d.code === 7816 && d.message.includes("stride-misaligned"))).toBe(true);
      expect(
        diags.some((d) => d.code === 7816 && d.message.includes("i == 4") && d.message.includes("unreachable")),
      ).toBe(true);
      expect(
        diags.some((d) => d.code === 7816 && d.message.includes("j == 3") && d.message.includes("unreachable")),
      ).toBe(true);
    });

    it("passes aligned strided loops with reachable guards cleanly", () => {
      const cleanLoopSrc = `
        function GoodStride
          output Integer acc;
        algorithm
          acc := 0;
          for i in 1:2:9 loop
            if i == 5 then
              acc := acc + 1;
            end if;
          end for;
        end GoodStride;
      `;
      const diags = verifyModelicaLoopStrideCongruence(cleanLoopSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // M7817: TvpiDomain — Weighted two-variable linear relations & invariants
  // ---------------------------------------------------------------------------
  describe("M7817: TvpiDomain weighted two-variable relational invariants", () => {
    it("propagates weighted linear chains across equations and flags violated max/assert invariants", () => {
      const badTvpiSrc = `
        model BadTvpi
          Real x(min = 0.0, max = 5.0);
          Real y;
          Real z(max = 25.0);
        equation
          y = 2.0 * x;
          z = 3.0 * y;
          assert(z - 2.0 * x <= 15.0, "Relational bound exceeded");
        end BadTvpi;
      `;
      const diags = verifyModelicaTvpiInvariants(badTvpiSrc);
      expect(diags.some((d) => d.code === 7817 && d.message.includes("exceeds declared max = 25"))).toBe(true);
      expect(diags.some((d) => d.code === 7817 && d.message.includes("z - 2.0 * x <= 15.0"))).toBe(true);
    });

    it("proves correlated two-variable invariants safe when TVPI transitive closure holds", () => {
      // Interval analysis alone gets z in [0, 30], 2*x in [0, 10] => z - 2*x <= 30 (false alarm).
      // TVPI closure derives z = 6*x, so z - 2*x = 4*x <= 20 <= 22 is proven safe!
      const cleanTvpiSrc = `
        model CleanTvpi
          Real x(min = 0.0, max = 5.0);
          Real y;
          Real z(min = 0.0, max = 30.0);
        equation
          y = 2.0 * x;
          z = 3.0 * y;
          assert(z - 2.0 * x <= 22.0, "Relational bound holds");
        end CleanTvpi;
      `;
      const diags = verifyModelicaTvpiInvariants(cleanTvpiSrc);
      expect(diags).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // Combined entrypoint + DAEBuilder arena integration
  // ---------------------------------------------------------------------------
  describe("verifyModelicaAdvancedAiLints combined + DAEBuilder arena support", () => {
    it("runs all checks standalone and respects className filter and optional DAEBuilder arena", async () => {
      const combinedSrc = `
        model CleanSystem
          parameter Real R(min = 1.0, max = 100.0) = 10.0;
          Real x(min = 0.0, max = 5.0);
          Real y(min = 0.0, max = 10.0);
        equation
          y = 2.0 * x;
          assert(y <= 10.0, "ok");
        end CleanSystem;

        model NoisySystem
          Real a(min = 1.0e6, max = 1.0e6 + 1.0);
          Real b(min = 1.0e6, max = 1.0e6 + 1.0);
          Real diff;
        equation
          diff = a - b;
        end NoisySystem;
      `;
      const cleanOnly = verifyModelicaAdvancedAiLints(combinedSrc, null, "CleanSystem");
      expect(cleanOnly).toEqual([]);

      const noisyOnly = verifyModelicaAdvancedAiLints(combinedSrc, undefined, "NoisySystem");
      expect(noisyOnly.some((d) => d.code === 7810)).toBe(true);

      // Direct DAEBuilder arena fallback when source is empty
      const arena = new DAEBuilder("ArenaTest");
      const xId = arena.interner.intern("x");
      const yId = arena.interner.intern("y");
      const diffId = arena.interner.intern("diff");
      const xVar = arena.addVariable(xId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
      const yVar = arena.addVariable(yId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
      arena.addVariable(diffId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
      arena.setVarAttr(xVar, "min", arena.addRealLiteral(1.0e6));
      arena.setVarAttr(xVar, "max", arena.addRealLiteral(1.0e6 + 1.0));
      arena.setVarAttr(yVar, "min", arena.addRealLiteral(1.0e6));
      arena.setVarAttr(yVar, "max", arena.addRealLiteral(1.0e6 + 1.0));
      const xRef = arena.addExpression(ExprKind.Name, xId, 0, 0);
      const yRef = arena.addExpression(ExprKind.Name, yId, 0, 0);
      const subExpr = arena.addExpression(ExprKind.Binary, BinOp.Sub, xRef, yRef);
      const diffRef = arena.addExpression(ExprKind.Name, diffId, 0, 0);
      arena.addEquation(EqKind.Simple, diffRef, subExpr, 0);

      const arenaDiags = verifyModelicaAdvancedAiLints("", arena);
      expect(arenaDiags.some((d) => d.code === 7810)).toBe(true);
    });
  });
});
