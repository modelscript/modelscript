// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  eliminateArenaAliases,
  EqKind,
  initBltWasm,
  Variability,
  VarType,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { simulateArena, simulateArenaAsync } from "../src/core/simulate-arena.js";

await initBltWasm();

function buildRotationalAliasAndKinematicDae(): DAEBuilder {
  // Models a rotational inertia + torque source + damper to fixed ground:
  //   drive.flange.tau = -drive.tau  (negated alias)
  //   drive.tau = 10.0               (constant torque)
  //   joint.phi = enc.phi            (positive alias, enc.phi survives as root)
  //   joint.w = der(joint.phi)
  //   0.5 * der(joint.w) = -drive.flange.tau - damper.tau
  //   damper.phi_rel = 0.0 - joint.phi  (affine dependent kinematic state)
  //   damper.w_rel = der(damper.phi_rel)
  //   damper.a_rel = der(damper.w_rel)
  //   damper.tau = 2.0 * damper.w_rel
  //   damper.flange_a.tau = -damper.tau (negated alias)
  //
  // Analytical check at t=0 (phi(0)=1.0, w(0)=0.0):
  //   drive.tau = 10, drive.flange.tau = -10
  //   damper.tau = 0, damper.flange_a.tau = 0
  //   der(joint.w) = 20, der(damper.w_rel) = -20
  // At t > 0:
  //   drive.flange.tau == -drive.tau
  //   damper.flange_a.tau == -damper.tau
  //   der(joint.phi) == joint.w
  //   der(damper.phi_rel) == -joint.w
  //   der(damper.w_rel) == -der(joint.w)
  const arena = new DAEBuilder();
  arena.addVariable("drive.tau", VarType.Real, Variability.Continuous, Causality.Local, 10.0);
  arena.addVariable("drive.flange.tau", VarType.Real, Variability.Continuous, Causality.Local, -10.0);
  const encPhi = arena.addVariable("enc.phi", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
  const jointPhi = arena.addVariable("joint.phi", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
  const jointW = arena.addVariable("joint.w", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  arena.setVarFixed(encPhi, true);
  arena.setVarFixed(jointPhi, true);
  arena.setVarFixed(jointW, true);

  arena.addVariable("damper.phi_rel", VarType.Real, Variability.Continuous, Causality.Local, -1.0);
  arena.addVariable("damper.w_rel", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  arena.addVariable("damper.a_rel", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  arena.addVariable("damper.tau", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  arena.addVariable("damper.flange_a.tau", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

  arena.addEquation(EqKind.Simple, arena.addNameExpr("drive.tau"), arena.addRealLiteral(10.0));
  arena.addEquation(
    EqKind.Simple,
    arena.addNameExpr("drive.flange.tau"),
    arena.addNegateExpr(arena.addNameExpr("drive.tau")),
  );
  arena.addEquation(EqKind.Simple, arena.addNameExpr("joint.phi"), arena.addNameExpr("enc.phi"));
  arena.addEquation(EqKind.Simple, arena.addNameExpr("joint.w"), arena.addDerExpr(arena.addNameExpr("joint.phi")));
  // 0.5 * der(joint.w) = drive.tau + damper.tau  (since damper.w_rel = -joint.w, damper.tau = -2*joint.w)
  arena.addEquation(
    EqKind.Simple,
    arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(0.5), arena.addDerExpr(arena.addNameExpr("joint.w"))),
    arena.addBinaryExpr(
      BinOp.Sub,
      arena.addNegateExpr(arena.addNameExpr("drive.flange.tau")),
      arena.addNegateExpr(arena.addNameExpr("damper.tau")),
    ),
  );
  arena.addEquation(
    EqKind.Simple,
    arena.addNameExpr("damper.phi_rel"),
    arena.addBinaryExpr(BinOp.Sub, arena.addRealLiteral(0.0), arena.addNameExpr("joint.phi")),
  );
  arena.addEquation(
    EqKind.Simple,
    arena.addNameExpr("damper.w_rel"),
    arena.addDerExpr(arena.addNameExpr("damper.phi_rel")),
  );
  arena.addEquation(
    EqKind.Simple,
    arena.addNameExpr("damper.a_rel"),
    arena.addDerExpr(arena.addNameExpr("damper.w_rel")),
  );
  arena.addEquation(
    EqKind.Simple,
    arena.addNameExpr("damper.tau"),
    arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(2.0), arena.addNameExpr("damper.w_rel")),
  );
  arena.addEquation(
    EqKind.Simple,
    arena.addNameExpr("damper.flange_a.tau"),
    arena.addNegateExpr(arena.addNameExpr("damper.tau")),
  );

  eliminateArenaAliases(arena);
  return arena;
}

describe("Negated alias & eliminated kinematic derivative outputs", () => {
  for (const solver of ["rk4", "dopri5", "cvode"] as const) {
    it(`preserves negated alias signs and eliminated der() outputs with ${solver}`, async () => {
      const arena = buildRotationalAliasAndKinematicDae();
      const outputNames = [
        "drive.tau",
        "drive.flange.tau",
        "damper.tau",
        "damper.flange_a.tau",
        "joint.phi",
        "joint.w",
        "der(joint.phi)",
        "der(joint.w)",
        "der(damper.phi_rel)",
        "der(damper.w_rel)",
      ];
      const outputStringIds = outputNames.map((n) => arena.interner.intern(n));

      const res =
        solver === "cvode"
          ? await simulateArenaAsync(arena, {
              startTime: 0,
              stopTime: 0.2,
              step: 0.05,
              solver,
              rtol: 1e-6,
              atol: 1e-6,
              outputStringIds,
            })
          : simulateArena(arena, {
              startTime: 0,
              stopTime: 0.2,
              step: 0.05,
              solver,
              rtol: 1e-6,
              atol: 1e-6,
              outputStringIds,
            });

      const idx = new Map(res.states.map((s, i) => [s, i]));
      const last = res.y[res.y.length - 1]!;
      const get = (name: string, row = last) => row[idx.get(name)!]!;

      // Negated aliases must have exact opposite sign of their root
      assert.ok(Math.abs(get("drive.tau") - 10.0) < 1e-6, `drive.tau=${get("drive.tau")}`);
      assert.ok(Math.abs(get("drive.flange.tau") + 10.0) < 1e-6, `drive.flange.tau=${get("drive.flange.tau")}`);
      assert.ok(
        Math.abs(get("damper.flange_a.tau") + get("damper.tau")) < 1e-6,
        `damper.flange_a.tau=${get("damper.flange_a.tau")} vs -damper.tau=${-get("damper.tau")}`,
      );
      assert.ok(Math.abs(get("damper.tau")) > 1.0, `expected non-zero damper.tau, got ${get("damper.tau")}`);

      // Eliminated positive alias derivative: der(joint.phi) == joint.w (non-zero!)
      assert.ok(Math.abs(get("joint.w")) > 1.0, `expected non-zero joint.w, got ${get("joint.w")}`);
      assert.ok(
        Math.abs(get("der(joint.phi)") - get("joint.w")) < 1e-5,
        `der(joint.phi)=${get("der(joint.phi)")} vs joint.w=${get("joint.w")}`,
      );

      // Eliminated affine kinematic state derivatives: der(damper.phi_rel) == -joint.w, der(damper.w_rel) == -der(joint.w)
      assert.ok(
        Math.abs(get("der(damper.phi_rel)") + get("joint.w")) < 1e-5,
        `der(damper.phi_rel)=${get("der(damper.phi_rel)")} vs -joint.w=${-get("joint.w")}`,
      );
      assert.ok(
        Math.abs(get("der(damper.w_rel)") + get("der(joint.w)")) < 1e-5,
        `der(damper.w_rel)=${get("der(damper.w_rel)")} vs -der(joint.w)=${-get("der(joint.w)")}`,
      );
    });
  }
});
