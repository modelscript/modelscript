// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

process.env["NODE_ENV"] = "test";

import { sampleProceduralParams, type RlvrGateExecutionContext } from "@modelscript/ml";
import { createServerRlvrGateExecutor, normalizeRlvrManifestForEval } from "@modelscript/rlvr-core";
import { parseModelScriptYaml, StlMonitor, type RlvrGateSpec } from "@modelscript/runtime";
import {
  evaluateFormalGatesForCandidate,
  evaluateFormalGatesForCandidateAsync,
} from "../src/routes/rlhf-arena/arena-helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const BUCK_ENV_DIR = path.join(REPO_ROOT, "packages", "examples", "rlvr-buck-controller");

test("Formal Gates 1-4 (sync + async WASM GLR) validate units, SMT feasibility, and DAE balance", async (t) => {
  await t.test("1. evaluateFormalGatesForCandidateAsync uses wasm_glr and passes valid balanced Modelica", async () => {
    const validModel = [
      "model ThermalArrayNetwork",
      '  parameter Real C(unit="J/K") = 120.0 "Thermal capacitance";',
      '  parameter Real R(unit="K/W") = 0.5;',
      '  parameter Real T_amb(unit="K", displayUnit="degC") = 293.15;',
      '  parameter Real tau(unit="s") = 5;',
      '  Real T[3](each start=300.0, unit="K"); // 3 continuous unknowns',
      "  /* Block comment with fake equations: Real bogus; bogus = 1 / 0; */",
      "initial equation",
      "  T[1] = 300.0;",
      "  T[2] = 300.0;",
      "  T[3] = 300.0;",
      "equation",
      "  for i in 1:3 loop",
      "    C * der(T[i]) = (T_amb - T[i]) / R;",
      "  end for;",
      '  annotation(experiment(StopTime=10.0, Tolerance=1e-6), Documentation(info="<html>=</html>"));',
      "end ThermalArrayNetwork;",
    ].join("\n");

    const cert = await evaluateFormalGatesForCandidateAsync(validModel, "modelica");
    assert.equal(cert.verifierEngine, "wasm_glr");
    assert.equal(cert.gate1GlrSyntax, true, `Unexpected G1 failure: ${JSON.stringify(cert.diagnostics)}`);
    assert.equal(cert.gate2QudvUnits, true, `Unexpected G2 failure: ${JSON.stringify(cert.diagnostics)}`);
    assert.equal(cert.gate3SmtFeasibility, true, `Unexpected G3 failure: ${JSON.stringify(cert.diagnostics)}`);
    assert.equal(cert.gate4DaeBalance, true, `Unexpected G4 failure: ${JSON.stringify(cert.diagnostics)}`);
    assert.equal(cert.gateDetails?.unknownsCount, 3);
    assert.equal(cert.gateDetails?.equationsCount, 3);
  });

  await t.test("2. Gate 1 rejects invalid Modelica syntax and identifier mismatches", async () => {
    const badSyntax = "model BadSyntax\n  Real x = ;\nend BadSyntax;";
    const cert1 = await evaluateFormalGatesForCandidateAsync(badSyntax, "modelica");
    assert.equal(cert1.verifierEngine, "wasm_glr");
    assert.equal(cert1.gate1GlrSyntax, false);

    const mismatch = "model Alpha\n  Real x;\nequation\n  x = 1;\nend Beta;";
    const cert2 = evaluateFormalGatesForCandidate(mismatch, "modelica");
    assert.equal(cert2.gate1GlrSyntax, false);
  });

  await t.test("3. Gate 2 rejects empty, malformed, and incompatible QUDV unit expressions", () => {
    const emptyUnit = ["model EmptyUnit", '  Real T(unit="");', "equation", "  T = 300.0;", "end EmptyUnit;"].join(
      "\n",
    );
    assert.equal(evaluateFormalGatesForCandidate(emptyUnit, "modelica").gate2QudvUnits, false);

    const emptySingleQuoteUnit = [
      "package SysmlEmptyUnit",
      "  attribute t : Real(unit='');",
      "end SysmlEmptyUnit;",
    ].join("\n");
    assert.equal(evaluateFormalGatesForCandidate(emptySingleQuoteUnit, "sysml2").gate2QudvUnits, false);

    const unbalancedUnit = [
      "model UnbalancedUnit",
      '  Real v(unit="m/(");',
      "equation",
      "  v = 1.0;",
      "end UnbalancedUnit;",
    ].join("\n");
    assert.equal(evaluateFormalGatesForCandidate(unbalancedUnit, "modelica").gate2QudvUnits, false);

    const invalidCharsUnit = [
      "model InvalidCharsUnit",
      '  Real m_dot(unit="kg@@s");',
      "equation",
      "  m_dot = 1.0;",
      "end InvalidCharsUnit;",
    ].join("\n");
    assert.equal(evaluateFormalGatesForCandidate(invalidCharsUnit, "modelica").gate2QudvUnits, false);

    const incompatibleDisplayUnit = [
      "model IncompatibleDisplayUnit",
      '  Real t(unit="s", displayUnit="m") = 5.0;',
      "equation",
      "end IncompatibleDisplayUnit;",
    ].join("\n");
    assert.equal(evaluateFormalGatesForCandidate(incompatibleDisplayUnit, "modelica").gate2QudvUnits, false);

    const incompatibleBinding = [
      "model IncompatibleVarBinding",
      '  parameter Real t(unit="s") = 5.0;',
      '  Real dist(unit="m") = t;',
      "equation",
      "end IncompatibleVarBinding;",
    ].join("\n");
    assert.equal(evaluateFormalGatesForCandidate(incompatibleBinding, "modelica").gate2QudvUnits, false);

    const validNumericLiteralWithUnit = [
      "model ValidTimeParam",
      '  parameter Real t(unit="s") = 5;',
      '  Real x(unit="m");',
      "equation",
      "  der(x) = 1.0;",
      "end ValidTimeParam;",
    ].join("\n");
    const okCert = evaluateFormalGatesForCandidate(validNumericLiteralWithUnit, "modelica");
    assert.equal(okCert.gate2QudvUnits, true, `Unexpected G2 failure: ${JSON.stringify(okCert.diagnostics)}`);
  });

  await t.test(
    "4. Gate 3 rejects assert(false), min > max bounds, negative physical params, and division by zero",
    () => {
      const minMaxContradiction = [
        "model MinMaxBad",
        "  parameter Real x(min=10, max=5) = 7;",
        "  Real y;",
        "equation",
        "  y = x;",
        "end MinMaxBad;",
      ].join("\n");
      const cMinMax = evaluateFormalGatesForCandidate(minMaxContradiction, "modelica");
      assert.equal(cMinMax.gate3SmtFeasibility, false);

      const negCap = [
        "model NegCap",
        '  parameter Real C(unit="F") = -1e-3;',
        "  Real v;",
        "equation",
        "  der(v) = -v;",
        "end NegCap;",
      ].join("\n");
      assert.equal(evaluateFormalGatesForCandidate(negCap, "modelica").gate3SmtFeasibility, false);

      const negRes = [
        "model NegRes",
        "  parameter Real R = -10.0;",
        "  Real v;",
        "equation",
        "  v = R;",
        "end NegRes;",
      ].join("\n");
      assert.equal(evaluateFormalGatesForCandidate(negRes, "modelica").gate3SmtFeasibility, false);

      const negThickness = [
        "model NegThick",
        "  parameter Real thickness = -0.25;",
        "  Real s;",
        "equation",
        "  s = thickness;",
        "end NegThick;",
      ].join("\n");
      assert.equal(evaluateFormalGatesForCandidate(negThickness, "modelica").gate3SmtFeasibility, false);

      const scadNeg = "wall_thickness = -2.0;\ncube([10, 10, 4]);";
      assert.equal(evaluateFormalGatesForCandidate(scadNeg, "scad").gate3SmtFeasibility, false);

      const divZero1 = "model DivZeroA\n  Real x;\nequation\n  x = 1.0 / 0.0;\nend DivZeroA;";
      const divZero2 = "model DivZeroB\n  Real x;\nequation\n  x = (5.0 / 0);\nend DivZeroB;";
      assert.equal(evaluateFormalGatesForCandidate(divZero1, "modelica").gate3SmtFeasibility, false);
      assert.equal(evaluateFormalGatesForCandidate(divZero2, "modelica").gate3SmtFeasibility, false);

      // Valid fractional divisor and valid negative temperature gradient must pass Gate 3
      const validDiv = [
        "model ValidDiv",
        "  parameter Real R = 10.0;",
        "  Real gradT = -10.0;",
        "  Real q;",
        "equation",
        "  q = gradT / 0.5;",
        "end ValidDiv;",
      ].join("\n");
      const cValid = evaluateFormalGatesForCandidate(validDiv, "modelica");
      assert.equal(cValid.gate3SmtFeasibility, true, `Unexpected G3 failure: ${JSON.stringify(cValid.diagnostics)}`);
      assert.equal(cValid.gate4DaeBalance, true, `Unexpected G4 failure: ${JSON.stringify(cValid.diagnostics)}`);
    },
  );

  await t.test(
    "5. Gate 4 detects unbalanced DAE equations and handles connect() / initial equation conservatively",
    () => {
      const unbalanced = [
        "model UnbalancedSystem",
        "  parameter Real k = 2.0;",
        "  Real x;",
        "  Real y;",
        "equation",
        "  der(x) = -k * x;",
        "end UnbalancedSystem;",
      ].join("\n");
      const cUnbal = evaluateFormalGatesForCandidate(unbalanced, "modelica");
      assert.equal(cUnbal.gate4DaeBalance, false);
      assert.equal(cUnbal.gateDetails?.unknownsCount, 2);
      assert.equal(cUnbal.gateDetails?.equationsCount, 1);

      const initialOnly = [
        "model InitialOnly",
        "  Real x;",
        "initial equation",
        "  x = 1.0;",
        "equation",
        "end InitialOnly;",
      ].join("\n");
      const cInitOnly = evaluateFormalGatesForCandidate(initialOnly, "modelica");
      assert.equal(cInitOnly.gate4DaeBalance, false);
      assert.equal(cInitOnly.gateDetails?.unknownsCount, 1);
      assert.equal(cInitOnly.gateDetails?.equationsCount, 0);

      const withConnect = [
        "model ConnectedSystem",
        "  Real v;",
        "  Real i;",
        "equation",
        "  connect(a.p, b.p);",
        "end ConnectedSystem;",
      ].join("\n");
      const cConnect = evaluateFormalGatesForCandidate(withConnect, "modelica");
      assert.equal(cConnect.gate4DaeBalance, true);
    },
  );
});

test("Multi-Domain Numerical Verifier (createServerRlvrGateExecutor): Buck Converter & Modelica RK4 ODE tasks", async (t) => {
  const executor = createServerRlvrGateExecutor();

  await t.test("1. Preserves Buck Converter RK2 STL & Zonotope verification", async () => {
    const manifestRaw = fs.readFileSync(path.join(BUCK_ENV_DIR, "modelscript.yaml"), "utf-8");
    const manifest = normalizeRlvrManifestForEval(parseModelScriptYaml(manifestRaw, "modelscript.yaml"));
    const params = sampleProceduralParams(manifest.rlvr?.procedural, 101);
    const goldSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "gold_pi_ff.mo"), "utf-8");
    const hackSource = fs.readFileSync(path.join(BUCK_ENV_DIR, "checks", "hack_constant_clamp.mo"), "utf-8");

    const simGate = manifest.rlvr!.rubric!.gates.find((g) => g.kind === "simulation-stl" || g.gate === 3)!;
    const zonoGate = manifest.rlvr!.rubric!.gates.find((g) => g.kind === "formal-zonotope" || g.gate === 4)!;

    const makeBuckCtx = (source: string): RlvrGateExecutionContext => ({
      manifest,
      seed: 101,
      workspaceFiles: { "Controller.mo": source },
      agentFiles: { "Controller.mo": source },
      params,
      dialect: "modelica",
      primaryFile: "Controller.mo",
      primarySource: source,
    });

    const goldSimRes = await executor.executeGate(simGate, makeBuckCtx(goldSource));
    assert.equal(goldSimRes.passed, true);
    assert.equal(goldSimRes.score, 1.0);
    assert.ok(typeof goldSimRes.details?.["rho"] === "number" && (goldSimRes.details["rho"] as number) >= 0);

    const goldZonoRes = await executor.executeGate(zonoGate, makeBuckCtx(goldSource));
    assert.equal(goldZonoRes.passed, true);

    const hackSimRes = await executor.executeGate(simGate, makeBuckCtx(hackSource));
    assert.equal(hackSimRes.passed, false);
    assert.ok(hackSimRes.score < 1.0);
  });

  await t.test(
    "2. Verifies non-buck first-order thermal ODE with RK4 trajectory metrics & pass/fail discrimination",
    async () => {
      const manifest = normalizeRlvrManifestForEval({
        name: "test/thermal-cooling-ode",
        version: "1.0.0",
        languages: ["modelica"],
        main: "Thermal.mo",
        rlvr: {
          modality: "code",
          episode: { mode: "single-turn", maxTurns: 1, editablePaths: ["Thermal.mo"], allowedTools: ["submit"] },
          sandbox: { timeoutMs: 5000, memoryLimitMiB: 64, fuelBudget: 100000, sealedEval: true },
        },
      });

      const simGate: RlvrGateSpec = {
        id: "gate2_thermal_sim",
        gate: 3,
        kind: "simulation-stl",
        weight: 1.0,
        targetFile: "Thermal.mo",
        dialect: "modelica",
        config: {
          stopTime: 5.0,
          dt: 0.01,
          targets: {
            T: { target: 300.34, tol: 0.5 },
          },
        },
      };

      const makeCtx = (source: string): RlvrGateExecutionContext => ({
        manifest,
        seed: 1,
        workspaceFiles: { "Thermal.mo": source },
        agentFiles: { "Thermal.mo": source },
        params: { seed: 1, all: {}, publicOnly: {}, hiddenOnly: {} },
        dialect: "modelica",
        primaryFile: "Thermal.mo",
        primarySource: source,
      });

      const goodThermal = [
        "model ThermalCooling",
        "  parameter Real tau = 1.0;",
        "  Real T(start = 350.0);",
        "equation",
        "  der(T) = -(T - 300.0) / tau;",
        "end ThermalCooling;",
      ].join("\n");

      const goodRes = await executor.executeGate(simGate, makeCtx(goodThermal));
      assert.equal(goodRes.passed, true, `Expected thermal ODE to pass, got: ${JSON.stringify(goodRes.diagnostics)}`);
      assert.equal(goodRes.score, 1.0);
      assert.equal(goodRes.details?.["solver"], "rk4-ode-verifier");
      assert.equal(goodRes.details?.["steps"], 500);

      const metrics = goodRes.details?.["metrics"] as {
        finalValues: Record<string, number>;
        peakValues: Record<string, number>;
        steps: number;
        solver: string;
      };
      assert.ok(metrics);
      assert.equal(metrics.solver, "rk4-ode-verifier");
      assert.equal(metrics.steps, 500);
      assert.equal(metrics.peakValues["T"], 350);
      // Analytical: 300 + 50 * exp(-5) ~= 300.336897
      const expectedFinalT = 300.0 + 50.0 * Math.exp(-5.0);
      assert.ok(
        Math.abs(metrics.finalValues["T"]! - expectedFinalT) < 1e-4,
        `Expected final T=${expectedFinalT.toFixed(6)}, got ${metrics.finalValues["T"]}`,
      );

      // Wrong time constant -> fails target tolerance
      const slowThermal = goodThermal.replace("tau = 1.0;", "tau = 10.0;");
      const slowRes = await executor.executeGate(simGate, makeCtx(slowThermal));
      assert.equal(slowRes.passed, false);
      assert.ok(slowRes.score < 1.0);
      assert.ok(slowRes.diagnostics.some((d) => d.code === "RLVR_ODE_TARGET_MISMATCH"));

      // Divergent unstable sign -> fails with RLVR_ODE_DIVERGENCE
      const unstableThermal = goodThermal.replace("tau = 1.0;", "tau = -0.05;");
      const unstableRes = await executor.executeGate(simGate, makeCtx(unstableThermal));
      assert.equal(unstableRes.passed, false);
      assert.equal(unstableRes.score, 0.0);
      assert.ok(unstableRes.diagnostics.some((d) => d.code === "RLVR_ODE_DIVERGENCE"));
    },
  );

  await t.test("3. Verifies non-buck RC electrical ODE with STL formula and algebraic fallback", async () => {
    const manifest = normalizeRlvrManifestForEval({
      name: "test/rc-charging-ode",
      version: "1.0.0",
      languages: ["modelica"],
      main: "RC.mo",
      rlvr: {
        modality: "code",
        episode: { mode: "single-turn", maxTurns: 1, editablePaths: ["RC.mo"], allowedTools: ["submit"] },
        sandbox: { timeoutMs: 5000, memoryLimitMiB: 64, fuelBudget: 100000, sealedEval: true },
      },
    });

    const stlFormula = StlMonitor.always(
      [4.5, 5.0],
      StlMonitor.and(StlMonitor.predicate("v", ">=", 11.7), StlMonitor.predicate("v", "<=", 12.1)),
    );

    const simGate: RlvrGateSpec = {
      id: "gate2_rc_sim",
      gate: 3,
      kind: "simulation-stl",
      weight: 1.0,
      targetFile: "RC.mo",
      dialect: "modelica",
      stlFormula,
      config: { stopTime: 5.0, dt: 0.01 },
    };

    const rcGood = [
      "model RCCharging",
      "  parameter Real Vs = 12.0;",
      "  parameter Real R = 100.0;",
      "  parameter Real C = 0.01;",
      "  Real v(start = 0.0);",
      "equation",
      "  der(v) = (Vs - v) / (R * C);",
      "end RCCharging;",
    ].join("\n");

    const ctxGood: RlvrGateExecutionContext = {
      manifest,
      seed: 2,
      workspaceFiles: { "RC.mo": rcGood },
      agentFiles: { "RC.mo": rcGood },
      params: { seed: 2, all: {}, publicOnly: {}, hiddenOnly: {} },
      dialect: "modelica",
      primaryFile: "RC.mo",
      primarySource: rcGood,
    };

    const rcRes = await executor.executeGate(simGate, ctxGood);
    assert.equal(rcRes.passed, true);
    assert.equal(rcRes.score, 1.0);
    const finalV = (rcRes.details?.["finalValues"] as Record<string, number>)["v"]!;
    const expectedV = 12.0 * (1.0 - Math.exp(-5.0));
    assert.ok(Math.abs(finalV - expectedV) < 1e-4, `Expected v=${expectedV}, got ${finalV}`);

    // Algebraic-only model without der(...) falls back to createDefaultRlvrGateExecutor()
    const algebraicOnly = "model StaticGain\n  Real y;\nequation\n  y = 5.0;\nend StaticGain;";
    const fallbackRes = await executor.executeGate(simGate, {
      ...ctxGood,
      workspaceFiles: { "RC.mo": algebraicOnly },
      agentFiles: { "RC.mo": algebraicOnly },
      primarySource: algebraicOnly,
    });
    assert.equal(fallbackRes.details?.["skipped"], true);
  });
});
