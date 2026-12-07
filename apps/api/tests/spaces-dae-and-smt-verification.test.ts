// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env["NODE_ENV"] = "test";

import {
  evaluateFormalGatesForCandidate,
  evaluateFormalGatesForCandidateAsync,
} from "../src/routes/rlhf-arena/arena-helpers.js";
import { computeEcoSimulationVerificationWithDae } from "../src/services/spaces/eco-simulation-gate-service.js";
import { commitFilesToBareGitVault } from "../src/services/spaces/space-git-vault.js";

function makeAcausalCircuitModel(resistanceOhm: number, capacitanceF: number): string {
  return `connector Pin
  Real v;
  flow Real i;
end Pin;

partial model TwoPin
  Pin p;
  Pin n;
  Real v;
  Real i;
equation
  v = p.v - n.v;
  0 = p.i + n.i;
  i = p.i;
end TwoPin;

model Resistor
  extends TwoPin;
  parameter Real R = 10.0;
equation
  v = i * R;
end Resistor;

model Capacitor
  extends TwoPin;
  parameter Real C = 0.25;
  Real vc(start = 0.0, fixed = true);
equation
  vc = v;
  i = C * der(vc);
end Capacitor;

model ConstantVoltage
  extends TwoPin;
  parameter Real V = 12.0;
equation
  v = V;
end ConstantVoltage;

model Ground
  Pin p;
equation
  p.v = 0.0;
end Ground;

model AcausalRcCircuit
  ConstantVoltage src(V = 12.0);
  Resistor r1(R = ${resistanceOhm});
  Capacitor c1(C = ${capacitanceF});
  Ground gnd;
equation
  connect(src.p, r1.p);
  connect(r1.n, c1.p);
  connect(c1.n, src.n);
  connect(src.n, gnd.p);
end AcausalRcCircuit;
`;
}

test("Full Acausal DAE Solver (computeEcoSimulationVerificationWithDae) on connected Modelica system", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-eco-dae-test-"));
  const bareRepoDir = path.join(tmpDir, "acausal-rc.git");
  execFileSync("git", ["init", "--bare", bareRepoDir], { stdio: "ignore" });

  t.after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  });

  const baselineCode = makeAcausalCircuitModel(10.0, 0.25);
  const modifiedBranchCode = makeAcausalCircuitModel(4.0, 0.25);

  const mainSha = commitFilesToBareGitVault({
    repoPath: bareRepoDir,
    branch: "main",
    message: "feat: add baseline acausal RC circuit",
    files: [{ path: "models/AcausalRcCircuit.mo", content: baselineCode }],
  });
  assert.ok(mainSha, "Baseline commit should succeed");

  const ecoSha = commitFilesToBareGitVault({
    repoPath: bareRepoDir,
    branch: "eco/reduce-resistance",
    message: "tune: reduce R from 10 to 4 Ohm",
    files: [{ path: "models/AcausalRcCircuit.mo", content: modifiedBranchCode }],
  });
  assert.ok(ecoSha, "ECO branch commit should succeed");

  await t.test("1. Flattens and simulates coupled algebraic + differential acausal Modelica circuit", async () => {
    const res = await computeEcoSimulationVerificationWithDae({
      repoPath: bareRepoDir,
      baseRef: "main",
      targetRef: "eco/reduce-resistance",
      impactedModels: ["models/AcausalRcCircuit.mo"],
      severity: "standard",
    });

    assert.equal(res.isSyntheticFallback, false);
    assert.equal(res.solver, "ModelScript DAE + SUNDIALS/BDF");
    assert.ok(res.variablesCount >= 10, `Expected flattened acausal variablesCount >= 10, got ${res.variablesCount}`);
    assert.ok(res.equationsCount >= 10, `Expected flattened acausal equationsCount >= 10, got ${res.equationsCount}`);
    assert.equal(res.trajectories.length, 41);
    assert.equal(res.trajectories[0]?.time, 0);
    assert.equal(res.trajectories[40]?.time, 10);
    assert.ok(
      res.maxRelError > 0.05,
      `Expected non-zero maxRelError when R changes from 10 to 4 Ohm, got ${res.maxRelError}`,
    );
    assert.ok(
      res.trajectories.some((pt) => Math.abs(pt.branch - pt.baseline) > 1e-3),
      "Expected DAE trajectories to differ between baseline and modified ECO branch",
    );
    assert.ok(res.checks.some((c) => c.name.includes("Finiteness") && c.status === "passed"));
    assert.ok(res.checks.some((c) => c.name.includes("Overshoot")));
    assert.ok(res.checks.some((c) => c.name.includes("Settling")));
  });

  await t.test("2. Identical baseline and branch acausal models yield zero maxRelError and pass", async () => {
    const res = await computeEcoSimulationVerificationWithDae({
      repoPath: bareRepoDir,
      baseRef: "main",
      targetRef: "main",
      impactedModels: ["models/AcausalRcCircuit.mo"],
      severity: "minor",
    });

    assert.equal(res.isSyntheticFallback, false);
    assert.equal(res.solver, "ModelScript DAE + SUNDIALS/BDF");
    assert.equal(res.maxRelError, 0);
    assert.equal(res.gateStatus, "passed");
  });

  await t.test("3. Falls back cleanly to computeEcoSimulationVerification when no simulatable DAE exists", async () => {
    const emptyRepo = path.join(tmpDir, "empty.git");
    execFileSync("git", ["init", "--bare", emptyRepo], { stdio: "ignore" });

    const fallback = await computeEcoSimulationVerificationWithDae({
      repoPath: emptyRepo,
      baseRef: "main",
      targetRef: "eco/docs",
      impactedModels: ["README.md"],
      severity: "standard",
    });

    assert.equal(fallback.isSyntheticFallback, true);
    assert.equal(fallback.trajectories.length, 41);
  });
});

test("Formal SMT Gate 3 (evaluateFormalGatesForCandidateAsync) detects transitive contradictions", async (t) => {
  await t.test("1. Sync check preserves algebraic_rules smtEngine while async uses formal_smt", async () => {
    const feasibleModel = `model FeasibleBounds
  parameter Real a = 5.0;
  parameter Real b = 10.0;
  Real x(min = 0.0, max = 20.0);
  Real y(min = 5.0, max = 15.0);
equation
  x = y;
  der(y) = -y;
  assert(a <= b, "a must be <= b");
  assert(x <= 15.0, "x bounded by 15");
end FeasibleBounds;
`;

    const syncCert = evaluateFormalGatesForCandidate(feasibleModel, "modelica");
    assert.equal(syncCert.gate3SmtFeasibility, true);
    assert.equal(syncCert.gateDetails?.smtEngine, "algebraic_rules");

    const asyncCert = await evaluateFormalGatesForCandidateAsync(feasibleModel, "modelica");
    assert.equal(asyncCert.verifierEngine, "wasm_glr");
    assert.equal(asyncCert.gate1GlrSyntax, true, JSON.stringify(asyncCert.diagnostics));
    assert.equal(asyncCert.gate2QudvUnits, true, JSON.stringify(asyncCert.diagnostics));
    assert.equal(asyncCert.gate3SmtFeasibility, true, JSON.stringify(asyncCert.diagnostics));
    assert.equal(asyncCert.gate4DaeBalance, true, JSON.stringify(asyncCert.diagnostics));
    assert.equal(asyncCert.gateDetails?.smtEngine, "formal_smt");
  });

  await t.test("2. Catches transitive interval/equality contradiction (x in [10,20], y in [0,5], x = y)", async () => {
    const eqContradiction = `model DisjointIntervalEq
  Real x(min = 10.0, max = 20.0);
  Real y(min = 0.0, max = 5.0);
equation
  x = y;
  der(x) = -x;
end DisjointIntervalEq;
`;
    const cert = await evaluateFormalGatesForCandidateAsync(eqContradiction, "modelica");
    assert.equal(cert.gate1GlrSyntax, true, JSON.stringify(cert.diagnostics));
    assert.equal(cert.gate3SmtFeasibility, false);
    assert.equal(cert.gateDetails?.smtEngine, "formal_smt");
    assert.ok(
      cert.diagnostics.some((d) => d.includes("Gate 3 [Formal SMT]")),
      `Expected Gate 3 [Formal SMT] diagnostic, got: ${JSON.stringify(cert.diagnostics)}`,
    );

    const assertEqContradiction = `model DisjointIntervalAssertEq
  Real x(min = 10.0, max = 20.0);
  Real y(min = 0.0, max = 5.0);
equation
  der(x) = -x;
  der(y) = -y;
  assert(x == y, "x must equal y");
end DisjointIntervalAssertEq;
`;
    const certAssert = await evaluateFormalGatesForCandidateAsync(assertEqContradiction, "modelica");
    assert.equal(certAssert.gate3SmtFeasibility, false);
    assert.equal(certAssert.gateDetails?.smtEngine, "formal_smt");
  });

  await t.test("3. Catches assert(a <= b) contradiction from parameter bindings", async () => {
    const assertParamContradiction = `model ParamAssertContradiction
  parameter Real a = 10.0;
  parameter Real b = 5.0;
  Real x;
equation
  x = a + b;
  assert(a <= b, "a must not exceed b");
end ParamAssertContradiction;
`;
    const cert = await evaluateFormalGatesForCandidateAsync(assertParamContradiction, "modelica");
    assert.equal(cert.gate1GlrSyntax, true, JSON.stringify(cert.diagnostics));
    assert.equal(cert.gate3SmtFeasibility, false);
    assert.equal(cert.gateDetails?.smtEngine, "formal_smt");
    assert.ok(cert.diagnostics.some((d) => d.includes("Gate 3 [Formal SMT]")));
  });

  await t.test("4. Catches strict inequality and multi-variable linear simplex contradictions", async () => {
    const strictIneqContradiction = `model StrictIneqBad
  Real x;
equation
  der(x) = -x;
  assert(x > 10.0, "lower bound");
  assert(x < 5.0, "upper bound");
end StrictIneqBad;
`;
    const cert1 = await evaluateFormalGatesForCandidateAsync(strictIneqContradiction, "modelica");
    assert.equal(cert1.gate3SmtFeasibility, false);
    assert.equal(cert1.gateDetails?.smtEngine, "formal_smt");

    const linearSimplexContradiction = `model LinearSimplexBad
  Real x;
  Real y;
equation
  x = 2.0 * y;
  der(y) = -y;
  assert(x >= 10.0, "x >= 10");
  assert(y <= 2.0, "y <= 2");
end LinearSimplexBad;
`;
    const cert2 = await evaluateFormalGatesForCandidateAsync(linearSimplexContradiction, "modelica");
    assert.equal(cert2.gate3SmtFeasibility, false);
    assert.equal(cert2.gateDetails?.smtEngine, "formal_smt");
  });
});
