// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeModelBlt } from "../src/workbench/panels/blt-analysis.js";

describe("analyzeModelBlt Pantelides structural index reduction", () => {
  it("reduces ElectroThermalServoDrive mechanical/EMF high-index constraints to balanced Index-1", () => {
    const code = `
model ServoDriveMechanicalSlice
  parameter Real k = 0.82;
  parameter Real J1 = 0.004;
  parameter Real J2 = 0.045;
  parameter Real c = 180.0;
  parameter Real d = 0.35;
  parameter Real R = 1.25;
  Real vDrive_v;
  Real motorEmf_v;
  Real motorEmf_i;
  Real motorEmf_p_v;
  Real motorEmf_phi;
  Real motorEmf_w;
  Real motorEmf_tau;
  Real motorEmf_flange_phi;
  Real motorEmf_flange_tau;
  Real motorEmf_fixed_flange_phi;
  Real motorEmf_internalSupport_phi;
  Real motorEmf_internalSupport_flange_phi;
  Real rotorInertia_phi;
  Real rotorInertia_w;
  Real rotorInertia_a;
  Real rotorInertia_flange_a_phi;
  Real rotorInertia_flange_a_tau;
  Real rotorInertia_flange_b_phi;
  Real rotorInertia_flange_b_tau;
  Real shaftCoupling_phi_rel;
  Real shaftCoupling_w_rel;
  Real shaftCoupling_a_rel;
  Real shaftCoupling_tau;
  Real shaftCoupling_flange_a_phi;
  Real shaftCoupling_flange_a_tau;
  Real shaftCoupling_flange_b_phi;
  Real shaftCoupling_flange_b_tau;
  Real loadInertia_phi;
  Real loadInertia_w;
  Real loadInertia_a;
  Real loadInertia_flange_a_phi;
  Real loadInertia_flange_a_tau;
equation
  vDrive_v = 12.0;
  motorEmf_fixed_flange_phi = 0.0;
  motorEmf_internalSupport_flange_phi = motorEmf_internalSupport_phi;
  motorEmf_internalSupport_flange_phi = motorEmf_fixed_flange_phi;
  motorEmf_phi = motorEmf_flange_phi - motorEmf_internalSupport_phi;
  motorEmf_w = der(motorEmf_phi);
  k * motorEmf_w = motorEmf_v;
  motorEmf_v = motorEmf_p_v;
  vDrive_v - motorEmf_p_v = R * motorEmf_i;
  motorEmf_tau = -k * motorEmf_i;
  motorEmf_tau = motorEmf_flange_tau;
  motorEmf_flange_phi = rotorInertia_flange_a_phi;
  motorEmf_flange_tau + rotorInertia_flange_a_tau = 0.0;
  rotorInertia_phi = rotorInertia_flange_a_phi;
  rotorInertia_phi = rotorInertia_flange_b_phi;
  rotorInertia_w = der(rotorInertia_phi);
  rotorInertia_a = der(rotorInertia_w);
  J1 * rotorInertia_a = rotorInertia_flange_a_tau + rotorInertia_flange_b_tau;
  rotorInertia_flange_b_phi = shaftCoupling_flange_a_phi;
  rotorInertia_flange_b_tau + shaftCoupling_flange_a_tau = 0.0;
  shaftCoupling_phi_rel = shaftCoupling_flange_b_phi - shaftCoupling_flange_a_phi;
  shaftCoupling_w_rel = der(shaftCoupling_phi_rel);
  shaftCoupling_a_rel = der(shaftCoupling_w_rel);
  shaftCoupling_tau = c * shaftCoupling_phi_rel + d * shaftCoupling_w_rel;
  shaftCoupling_flange_b_tau = shaftCoupling_tau;
  shaftCoupling_flange_a_tau = -shaftCoupling_tau;
  shaftCoupling_flange_b_phi = loadInertia_flange_a_phi;
  shaftCoupling_flange_b_tau + loadInertia_flange_a_tau = 0.0;
  loadInertia_phi = loadInertia_flange_a_phi;
  loadInertia_w = der(loadInertia_phi);
  loadInertia_a = der(loadInertia_w);
  J2 * loadInertia_a = loadInertia_flange_a_tau;
end ServoDriveMechanicalSlice;
`;
    const result = analyzeModelBlt(code, code.split("\n"), "ServoDriveMechanicalSlice", {
      sourceKind: "flattened",
    });

    assert.equal(result.diagnostics.status, "balanced");
    assert.equal(result.diagnostics.isBalanced, true);
    assert.deepEqual(result.diagnostics.unmatchedEqs, []);
    assert.deepEqual(result.diagnostics.unmatchedVars, []);
    assert.equal(result.stateVariables.length, 4);
    assert.deepEqual(result.stateVariables.map((s) => s.name).sort(), [
      "loadInertia_phi",
      "loadInertia_w",
      "rotorInertia_phi",
      "rotorInertia_w",
    ]);
    assert.ok(result.diagnostics.indexReduction);
    assert.equal(result.diagnostics.indexReduction.demotedStates.length, 3);
  });

  it("reduces Index-3 nonlinear Cartesian pendulum to balanced Index-1 with 2 ODE states", () => {
    const code = `
model Pendulum
  parameter Real m = 1.0;
  parameter Real L = 1.0;
  parameter Real g = 9.81;
  Real x(start = 1.0);
  Real y(start = 0.0);
  Real vx(start = 0.0);
  Real vy(start = 0.0);
  Real F;
equation
  der(x) = vx;
  der(y) = vy;
  m * der(vx) = -F * x / L;
  m * der(vy) = -m * g - F * y / L;
  x^2 + y^2 = L^2;
end Pendulum;
`;
    const result = analyzeModelBlt(code, code.split("\n"), "Pendulum");

    assert.equal(result.diagnostics.status, "balanced");
    assert.equal(result.diagnostics.isBalanced, true);
    assert.deepEqual(result.diagnostics.unmatchedEqs, []);
    assert.deepEqual(result.diagnostics.unmatchedVars, []);
    assert.equal(result.stateVariables.length, 2);
    assert.ok(result.diagnostics.indexReduction);
    assert.equal(result.diagnostics.indexReduction.iterations, 2);
  });

  it("preserves genuine algebraic structural singularity when no ODE states are constrained", () => {
    const code = `
model GenuineSingular
  Real x;
  Real y;
  Real z;
equation
  x + y = 1.0;
  2.0 * x + 2.0 * y = 2.0;
  x - y = 0.5;
end GenuineSingular;
`;
    const result = analyzeModelBlt(code, code.split("\n"), "GenuineSingular");

    assert.equal(result.diagnostics.status, "singular");
    assert.equal(result.diagnostics.isBalanced, false);
    assert.equal(result.diagnostics.unmatchedEqs.length, 1);
    assert.equal(result.diagnostics.unmatchedVars.length, 1);
    assert.equal(result.diagnostics.indexReduction, undefined);
  });

  it("preserves under-determined and over-determined diagnostics", () => {
    const under = `
model Under
  Real x;
  Real y;
equation
  x + y = 1.0;
end Under;
`;
    const over = `
model Over
  Real x;
equation
  x = 1.0;
  2.0 * x = 2.0;
end Over;
`;
    assert.equal(analyzeModelBlt(under, under.split("\n"), "Under").diagnostics.status, "under-determined");
    assert.equal(analyzeModelBlt(over, over.split("\n"), "Over").diagnostics.status, "over-determined");
  });

  it("retains if-then-else binding equations while stripping conditional component if suffixes", () => {
    const code = `
model ConditionalAndIfExprBindings
  parameter Boolean use_z = false;
  Real tau = time;
  Real y = if tau < 0.7 then 0.0 elseif tau < 1.15 then 1.0 else 2.0;
  Real z = if tau < 1.0 then 1.0 else 0.0 if use_z;
  Real w = 5.0 if use_z;
  Real opt if use_z;
equation
  opt = 0.0;
end ConditionalAndIfExprBindings;
`;
    const result = analyzeModelBlt(code, code.split("\n"), "ConditionalAndIfExprBindings");

    assert.equal(result.equations.length, 5);
    assert.equal(result.variables.length, 5);
    assert.equal(result.diagnostics.status, "balanced");
    assert.equal(result.diagnostics.isBalanced, true);
    assert.ok(result.equations.some((eq) => eq.lhs === "y" && eq.rhs.includes("if tau < 0.7 then 0.0")));
    assert.ok(result.equations.some((eq) => eq.lhs === "z" && eq.rhs === "if tau < 1.0 then 1.0 else 0.0"));
    assert.ok(result.equations.some((eq) => eq.lhs === "w" && eq.rhs === "5.0"));
    assert.ok(result.variables.some((v) => v.name === "opt"));
  });

  it("expands 1D and 2D array-literal equations for scalarized array declarations", () => {
    const code = `
model FlattenedMultiBodyShape
  Real baseFlange.R.T[1,1];
  Real baseFlange.R.T[1,2];
  Real baseFlange.R.T[1,3];
  Real baseFlange.R.T[2,1];
  Real baseFlange.R.T[2,2];
  Real baseFlange.R.T[2,3];
  Real baseFlange.R.T[3,1];
  Real baseFlange.R.T[3,2];
  Real baseFlange.R.T[3,3];
  Real baseFlange.r[1];
  Real baseFlange.r[2];
  Real baseFlange.r[3];
equation
  baseFlange.r = {0.0, 0.0, 0.0};
  baseFlange.R.T = {{1.0, 0.0, 0.0}, {0.0, 1.0, 0.0}, {0.0, 0.0, 1.0}};
end FlattenedMultiBodyShape;
`;
    const analysis = analyzeModelBlt(code, code.split("\n"), "FlattenedMultiBodyShape", {
      sourceKind: "flattened",
    });

    assert.equal(analysis.equations.length, 12);
    assert.equal(analysis.variables.length, 12);
    assert.equal(analysis.diagnostics.status, "balanced");
    assert.equal(analysis.diagnostics.degreesOfFreedom, 0);
    assert.equal(analysis.diagnostics.unmatchedEqs.length, 0);
    assert.equal(analysis.diagnostics.unmatchedVars.length, 0);
  });
});
