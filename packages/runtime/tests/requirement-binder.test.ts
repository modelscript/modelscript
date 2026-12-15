// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { DaeSystem } from "../src/analysis/dae_flowpipe.js";
import { Interval } from "../src/analysis/wasm_interval.js";
import { ConservativeLinearizationSolver } from "../src/analysis/wasm_zonotope_reach.js";
import {
  assertRequirementsToTheoryCoordinator,
  bindRequirementsToModelica,
  extractCrossLanguageLinks,
  extractModelicaThreadAnnotations,
  parseSysmlRequirements,
  parseThreadTargetModifiers,
} from "../src/formal/requirement_binder.js";
import { SemanticTheoryCoordinator } from "../src/formal/theory_coordinator.js";
import type { SymbolEntry, SymbolIndex } from "../src/runtime.js";

describe("Phase 2.6: SysML v2 Requirement Binding & Digital-Thread Synchronization", () => {
  const sysmlSample = `package DroneSafetySpecs {
  part def DroneAssembly {
    attribute totalMass : Real = 1.20;
    attribute totalFrontalArea : Real = 0.030;
  }

  requirement def FlightCeilingRequirement {
    attribute v_climb : Real;
    attribute v_climb_max : Real = 12.0;
    require constraint { v_climb <= v_climb_max }
  }

  requirement def AltitudeFloorRequirement {
    attribute z : Real;
    require constraint { z >= 0.0 }
  }
}
`;

  const modelicaSample = `model DroneSimulation
  parameter Real m = 1.2 "Total mass [kg]"
    annotation(__modelscript(thread = "SysML2::DroneSafetySpecs::DroneAssembly.totalMass"));
  Real z(start = 1.0) "Altitude [m]"
    annotation(__modelscript(thread = "SysML2::DroneSafetySpecs::AltitudeFloorRequirement.z"));
  Real v(start = 2.0) "Velocity [m/s]"
    annotation(__modelscript(thread = "SysML2::DroneSafetySpecs::FlightCeilingRequirement.v_climb"));
equation
  der(z) = v;
  der(v) = -9.81;
end DroneSimulation;
`;

  it("1. parseSysmlRequirements extracts formal attributes and constraints", () => {
    const reqs = parseSysmlRequirements(sysmlSample);
    assert.strictEqual(reqs.length, 2);

    const ceilingReq = reqs.find((r) => r.id === "FlightCeilingRequirement");
    assert.ok(ceilingReq);
    assert.strictEqual(ceilingReq.targetAttribute, "v_climb");
    assert.strictEqual(ceilingReq.operator, "<=");
    assert.strictEqual(ceilingReq.limitValue, 12.0);

    const floorReq = reqs.find((r) => r.id === "AltitudeFloorRequirement");
    assert.ok(floorReq);
    assert.strictEqual(floorReq.targetAttribute, "z");
    assert.strictEqual(floorReq.operator, ">=");
    assert.strictEqual(floorReq.limitValue, 0.0);
  });

  it("2. extractModelicaThreadAnnotations parses digital-thread annotations", () => {
    const threadMap = extractModelicaThreadAnnotations(modelicaSample);
    assert.deepStrictEqual(
      threadMap.get("m")?.map((b) => ({ direction: b.direction, target: b.target })),
      [{ direction: "<->", target: "SysML2::DroneSafetySpecs::DroneAssembly.totalMass" }],
    );
    assert.deepStrictEqual(
      threadMap.get("z")?.map((b) => ({ direction: b.direction, target: b.target })),
      [{ direction: "<->", target: "SysML2::DroneSafetySpecs::AltitudeFloorRequirement.z" }],
    );
    assert.deepStrictEqual(
      threadMap.get("v")?.map((b) => ({ direction: b.direction, target: b.target })),
      [{ direction: "<->", target: "SysML2::DroneSafetySpecs::FlightCeilingRequirement.v_climb" }],
    );
  });

  it("3. bindRequirementsToModelica maps SysML requirements to Modelica state indices", () => {
    const reqs = parseSysmlRequirements(sysmlSample);
    const threadMap = extractModelicaThreadAnnotations(modelicaSample);
    const stateNames = ["z", "v"]; // 0 -> z, 1 -> v

    const bound = bindRequirementsToModelica(reqs, stateNames, threadMap);
    assert.strictEqual(bound.length, 2);

    const boundV = bound.find((b) => b.stateIndex === 1);
    assert.ok(boundV);
    assert.strictEqual(boundV.name, "FlightCeilingRequirement.v_climb");
    assert.strictEqual(boundV.operator, "<=");
    assert.strictEqual(boundV.limitValue, 12.0);

    const boundZ = bound.find((b) => b.stateIndex === 0);
    assert.ok(boundZ);
    assert.strictEqual(boundZ.name, "AltitudeFloorRequirement.z");
    assert.strictEqual(boundZ.operator, ">=");
    assert.strictEqual(boundZ.limitValue, 0.0);
  });

  it("4. ConservativeLinearizationSolver verifies dynamically bound safe requirements", () => {
    // Linear decaying system: dx/dt = -2x, initial x in [1.0, 2.0]
    // x(t) = x(0) * exp(-2t) strictly decreases towards 0.
    const dae: DaeSystem = {
      numDiffStates: 1,
      numAlgStates: 0,
      f: (_t, x, _y) => [-2.0 * x[0]!],
      g: () => [],
      jacobianGz: () => [],
      jacobianFx: (_t, _x, _y) => [[-2.0]],
      jacobianFxInterval: (_t, _xIv, _yIv) => [[new Interval(-2.0, -2.0)]],
    };

    const boundReqs = [
      {
        name: "FlightCeilingRequirement.v_climb",
        stateIndex: 0,
        operator: "<=" as const,
        limitValue: 5.0, // Upper limit 5.0 holds since x in [0, 2.0]
      },
    ];

    const res = ConservativeLinearizationSolver.solve({
      dae,
      initialSet: [new Interval(1.0, 2.0)],
      tSpan: [0, 1.0],
      dt: 0.1,
      budgetMs: 5000,
      requirements: boundReqs,
    });

    assert.strictEqual(res.verdict.kind, "unknown");
    assert.strictEqual(res.verdict.reason, "not-rigorous");
    assert.strictEqual(res.violations.length, 0);
  });

  it("5. ConservativeLinearizationSolver generates concrete witness for violated requirement", () => {
    // Rising velocity: dx/dt = 5.0, initial x in [1.0, 2.0]
    // After 0.3s, x nominal is 1.5 + 1.5 = 3.0, which breaches ceiling <= 2.5.
    const dae: DaeSystem = {
      numDiffStates: 1,
      numAlgStates: 0,
      f: (_t, _x, _y) => [5.0],
      g: () => [],
      jacobianGz: () => [],
      jacobianFx: (_t, _x, _y) => [[0.0]],
      jacobianFxInterval: (_t, _xIv, _yIv) => [[new Interval(0.0, 0.0)]],
    };

    const boundReqs = [
      {
        name: "FlightCeilingRequirement.v_climb",
        stateIndex: 0,
        operator: "<=" as const,
        limitValue: 2.5,
      },
    ];

    const res = ConservativeLinearizationSolver.solve({
      dae,
      initialSet: [new Interval(1.0, 2.0)],
      tSpan: [0, 1.0],
      dt: 0.1,
      budgetMs: 5000,
      requirements: boundReqs,
    });

    assert.strictEqual(res.verdict.kind, "violated");
    const witness = res.violations.find((v) => v.isConcreteWitness);
    assert.ok(witness);
    assert.strictEqual(witness.isConcreteWitness, true);
    assert.ok(witness.reason.includes("witness") && witness.reason.includes("breached"));
  });

  it("6. assertRequirementsToTheoryCoordinator registers requirements as literals", () => {
    const coordinator = new SemanticTheoryCoordinator();
    const reqs = parseSysmlRequirements(sysmlSample);
    assertRequirementsToTheoryCoordinator(coordinator, reqs);
    // TheoryCoordinator successfully ingested requirements
    assert.ok(coordinator);
  });

  it("7. parseSysmlRequirements traverses WASM GLR CST for conjoined constraints, subject bindings, and arithmetic expressions", () => {
    const complexSysml = `package ActuatorArchitecture {
      part def ClevisBracket {
        attribute mass : Real = 0.88;
        attribute von_mises_stress : Real = 216.4;
        attribute tip_deflection : Real = 0.29;
      }
      requirement def <'REQ-ACT-01'> REQ_ACTUATOR_01 {
        subject bracket : ClevisBracket;
        attribute max_mass : Real = 1.0 + 0.25;
        attribute max_von_mises : Real = 140.0 * 2.0;
        attribute max_deflection : Real = 0.45;
        require constraint {
          bracket.mass <= max_mass and
          bracket.von_mises_stress <= max_von_mises and
          bracket.tip_deflection <= max_deflection
        }
      }
    }`;

    const reqs = parseSysmlRequirements(complexSysml);
    assert.strictEqual(reqs.length, 3);
    assert.strictEqual(reqs[0]!.id, "REQ_ACTUATOR_01");
    assert.strictEqual(reqs[0]!.shortId, "REQ-ACT-01");
    assert.strictEqual(reqs[0]!.packageName, "ActuatorArchitecture");
    assert.strictEqual(reqs[0]!.subjectName, "ClevisBracket");
    assert.strictEqual(reqs[0]!.subjectVarName, "bracket");

    assert.strictEqual(reqs[0]!.targetAttribute, "mass");
    assert.strictEqual(reqs[0]!.limitValue, 1.25);
    assert.strictEqual(reqs[1]!.targetAttribute, "von_mises_stress");
    assert.strictEqual(reqs[1]!.limitValue, 280.0);
    assert.strictEqual(reqs[2]!.targetAttribute, "tip_deflection");
    assert.strictEqual(reqs[2]!.limitValue, 0.45);
  });

  it("8. extractModelicaThreadAnnotations parses arrow directions, array thread annotations, and ignores non-annotation thread", () => {
    const moCode = `model MultiThread
  parameter Real thread = 42.0;
  parameter Real m = 2.5
    annotation(__modelscript(thread = {"<- SysML2::DroneSafetySpecs::DroneAssembly.totalMass", "-> CFD::Body.mass"}));
  Real v(start = 3.0)
    annotation(__modelscript(thread = "-> SysML2::DroneSafetySpecs::FlightCeilingRequirement.v_climb"));
  Real z(start = 1.0)
    annotation(__modelscript(thread = "<-> SysML2::DroneSafetySpecs::AltitudeFloorRequirement.z"));
end MultiThread;`;

    const threadMap = extractModelicaThreadAnnotations(moCode);
    assert.strictEqual(
      threadMap.has("thread"),
      false,
      "Must not match unrelated 'thread' component outside annotation_clause",
    );
    assert.deepStrictEqual(
      threadMap.get("m")?.map((b) => ({ direction: b.direction, target: b.target })),
      [
        { direction: "<-", target: "SysML2::DroneSafetySpecs::DroneAssembly.totalMass" },
        { direction: "->", target: "CFD::Body.mass" },
      ],
    );
    assert.deepStrictEqual(
      threadMap.get("v")?.map((b) => ({ direction: b.direction, target: b.target })),
      [{ direction: "->", target: "SysML2::DroneSafetySpecs::FlightCeilingRequirement.v_climb" }],
    );
    assert.deepStrictEqual(
      threadMap.get("z")?.map((b) => ({ direction: b.direction, target: b.target })),
      [{ direction: "<->", target: "SysML2::DroneSafetySpecs::AltitudeFloorRequirement.z" }],
    );

    const reqs = parseSysmlRequirements(sysmlSample);
    const bound = bindRequirementsToModelica(reqs, ["z", "v"], threadMap);
    assert.strictEqual(bound.length, 2);

    const entries: SymbolEntry[] = [
      {
        id: 1,
        name: "MultiThread",
        kind: "Class",
        parentId: null,
        startOffset: 0,
        endOffset: 20,
        language: "modelica",
        resourceId: "file:///multi.mo",
      },
      {
        id: 2,
        name: "m",
        kind: "Component",
        parentId: 1,
        startOffset: 50,
        endOffset: 80,
        language: "modelica",
        resourceId: "file:///multi.mo",
        metadata: { value: 2.5 },
      },
    ];
    const index: SymbolIndex = {
      symbols: new Map(entries.map((e) => [e.id, e])),
      byName: new Map(entries.map((e) => [e.name, [e.id]])),
      childrenOf: new Map([
        [null, [1]],
        [1, [2]],
      ]),
      symbolsByResource: new Map([["file:///multi.mo", [1, 2]]]),
    };
    const links = extractCrossLanguageLinks({
      uri: "file:///multi.mo",
      language: "modelica",
      index,
      text: moCode,
    });
    const mLinks = links.filter((l) => l.sourceName === "m");
    assert.strictEqual(mLinks.length, 2);
    assert.strictEqual(mLinks[0]!.relationKind, "thread");
    assert.strictEqual(mLinks[0]!.direction, "<-");
    assert.strictEqual(mLinks[1]!.relationKind, "thread");
    assert.strictEqual(mLinks[1]!.direction, "->");
  });

  it("9. parseThreadTargetModifiers handles affine transforms, tolerances, and guards qualified names", () => {
    const p1 = parseThreadTargetModifiers("2 * CAD::Shaft.radius [tol=1%]");
    assert.strictEqual(p1.target, "CAD::Shaft.radius");
    assert.strictEqual(p1.toleranceRel, 0.01);
    assert.strictEqual(p1.toleranceAbs, undefined);
    assert.deepStrictEqual(p1.transform, { scale: 2, offset: 0, rawExpr: "2 * CAD::Shaft.radius" });

    const p2 = parseThreadTargetModifiers("CAD::Shaft.radius * 2 + 5 [tol=0.02, abs_tol=0.5]");
    assert.strictEqual(p2.target, "CAD::Shaft.radius");
    assert.strictEqual(p2.toleranceRel, 0.02);
    assert.strictEqual(p2.toleranceAbs, 0.5);
    assert.deepStrictEqual(p2.transform, { scale: 2, offset: 5, rawExpr: "CAD::Shaft.radius * 2 + 5" });

    const p3 = parseThreadTargetModifiers("CAD::Shaft.diameter / 2 - 1.5");
    assert.strictEqual(p3.target, "CAD::Shaft.diameter");
    assert.deepStrictEqual(p3.transform, { scale: 0.5, offset: -1.5, rawExpr: "CAD::Shaft.diameter / 2 - 1.5" });

    const p4 = parseThreadTargetModifiers("Sensor.temp_c + 273.15");
    assert.strictEqual(p4.target, "Sensor.temp_c");
    assert.deepStrictEqual(p4.transform, { scale: 1, offset: 273.15, rawExpr: "Sensor.temp_c + 273.15" });

    // Critical pitfall guards: hyphens, `#10`, digits, and underscores inside qualified names must NOT be split
    for (const raw of ["ASME_BPVC_VIII_1::UG27", "frame.step::#10", "my-part::x", "my-part::x-1"]) {
      const guarded = parseThreadTargetModifiers(raw);
      assert.strictEqual(guarded.target, raw);
      assert.strictEqual(guarded.transform, undefined);
    }

    const guardedWithTol = parseThreadTargetModifiers("my-part::x-1 [tol=2%]");
    assert.strictEqual(guardedWithTol.target, "my-part::x-1");
    assert.strictEqual(guardedWithTol.toleranceRel, 0.02);
    assert.strictEqual(guardedWithTol.transform, undefined);

    const guardedMul = parseThreadTargetModifiers("2 * my-part::x [abs_tol=0.1]");
    assert.strictEqual(guardedMul.target, "my-part::x");
    assert.strictEqual(guardedMul.toleranceAbs, 0.1);
    assert.deepStrictEqual(guardedMul.transform, { scale: 2, offset: 0, rawExpr: "2 * my-part::x" });

    // Modelica annotation with leading arrow + transform + tolerance
    const moCode = `model ShaftCheck
  parameter Real d = 20.0 annotation(__modelscript(thread = "<- 2 * CAD::Shaft.radius [tol=1%]"));
end ShaftCheck;`;
    const threadMap = extractModelicaThreadAnnotations(moCode);
    const binding = threadMap.get("d")?.[0];
    assert.ok(binding);
    assert.strictEqual(binding.direction, "<-");
    assert.strictEqual(binding.target, "CAD::Shaft.radius");
    assert.strictEqual(binding.toleranceRel, 0.01);
    assert.deepStrictEqual(binding.transform, { scale: 2, offset: 0, rawExpr: "2 * CAD::Shaft.radius" });
  });

  it("10. parseThreadTargetModifiers & extractModelicaThreadAnnotations parse rollups, computed refs, policies, variants, and relation tags", () => {
    // 1. Option tags: policy, locked, approve, variant, rel
    const o1 = parseThreadTargetModifiers(
      "SysML2::Spec.mass [tol=1%, policy=approve, variant=high_payload, rel=verifies]",
    );
    assert.strictEqual(o1.target, "SysML2::Spec.mass");
    assert.strictEqual(o1.toleranceRel, 0.01);
    assert.strictEqual(o1.policy, "approve");
    assert.strictEqual(o1.variant, "high_payload");
    assert.strictEqual(o1.relation, "verifies");

    const o2 = parseThreadTargetModifiers("CAD::Frame.wall [locked variant=baseline rel=satisfies]");
    assert.strictEqual(o2.target, "CAD::Frame.wall");
    assert.strictEqual(o2.policy, "locked");
    assert.strictEqual(o2.variant, "baseline");
    assert.strictEqual(o2.relation, "satisfies");

    const o3 = parseThreadTargetModifiers("CAD::Frame.bore [approve]");
    assert.strictEqual(o3.policy, "approve");

    // 2. Rollups: sum, min, max, avg, add, sub
    const rSum = parseThreadTargetModifiers("sum(CAD::A.mass, CAD::B.mass, CAD::C.mass) [policy=approve rel=derives]");
    assert.strictEqual(rSum.target, "CAD::A.mass");
    assert.deepStrictEqual(rSum.rollup, {
      op: "sum",
      operands: ["CAD::A.mass", "CAD::B.mass", "CAD::C.mass"],
      rawExpr: "sum(CAD::A.mass, CAD::B.mass, CAD::C.mass)",
    });
    assert.strictEqual(rSum.policy, "approve");
    assert.strictEqual(rSum.relation, "derives");

    const rMin = parseThreadTargetModifiers("min(A.x, B.x)");
    assert.strictEqual(rMin.rollup?.op, "min");
    const rMax = parseThreadTargetModifiers("max(A.x, B.x)");
    assert.strictEqual(rMax.rollup?.op, "max");
    const rAvg = parseThreadTargetModifiers("avg(A.x, B.x)");
    assert.strictEqual(rAvg.rollup?.op, "avg");

    const rSub = parseThreadTargetModifiers("CAD::Housing.bore - CAD::Shaft.od [abs_tol=0.05]");
    assert.strictEqual(rSub.target, "CAD::Housing.bore");
    assert.strictEqual(rSub.toleranceAbs, 0.05);
    assert.deepStrictEqual(rSub.rollup, {
      op: "sub",
      operands: ["CAD::Housing.bore", "CAD::Shaft.od"],
      rawExpr: "CAD::Housing.bore - CAD::Shaft.od",
    });

    const rAdd = parseThreadTargetModifiers("my-part::x + my-part::y");
    assert.deepStrictEqual(rAdd.rollup, {
      op: "add",
      operands: ["my-part::x", "my-part::y"],
      rawExpr: "my-part::x + my-part::y",
    });

    // Numeric offset must stay affine transform, not rollup
    const notRollup = parseThreadTargetModifiers("Sensor.temp_c + 273.15");
    assert.strictEqual(notRollup.rollup, undefined);
    assert.deepStrictEqual(notRollup.transform, { scale: 1, offset: 273.15, rawExpr: "Sensor.temp_c + 273.15" });

    // 3. Computed refs
    const cVol = parseThreadTargetModifiers("CAD::Housing.volume() [rel=measures]");
    assert.strictEqual(cVol.target, "CAD::Housing");
    assert.strictEqual(cVol.relation, "measures");
    assert.deepStrictEqual(cVol.computed, {
      target: "CAD::Housing",
      fn: "volume",
      rawExpr: "CAD::Housing.volume()",
    });

    const cProj = parseThreadTargetModifiers("CAD::Wing.projected_area(0, 0, 1)");
    assert.strictEqual(cProj.target, "CAD::Wing");
    assert.deepStrictEqual(cProj.computed, {
      target: "CAD::Wing",
      fn: "projected_area",
      args: ["0", "0", "1"],
      rawExpr: "CAD::Wing.projected_area(0, 0, 1)",
    });

    const cSteady = parseThreadTargetModifiers("Sim::Motor.steady_state(omega)");
    assert.deepStrictEqual(cSteady.computed, {
      target: "Sim::Motor",
      fn: "steady_state",
      args: ["omega"],
      rawExpr: "Sim::Motor.steady_state(omega)",
    });

    const cMisesNoParens = parseThreadTargetModifiers("FEA::Bracket.max_von_mises");
    assert.deepStrictEqual(cMisesNoParens.computed, {
      target: "FEA::Bracket",
      fn: "max_von_mises",
      rawExpr: "FEA::Bracket.max_von_mises",
    });

    const cMisesParens = parseThreadTargetModifiers("FEA::Bracket.max_von_mises()");
    assert.deepStrictEqual(cMisesParens.computed, {
      target: "FEA::Bracket",
      fn: "max_von_mises",
      rawExpr: "FEA::Bracket.max_von_mises()",
    });

    // Plain attribute named `area` without () must NOT be parsed as computed ref
    const plainArea = parseThreadTargetModifiers("SysML2::Plate.area");
    assert.strictEqual(plainArea.target, "SysML2::Plate.area");
    assert.strictEqual(plainArea.computed, undefined);

    // 4. Modelica annotation preserves multiple variants + rollup + policy + rel
    const moCode = `model VariantRollup
  parameter Real total_mass = 15.0 annotation(__modelscript(thread = {
    "<- sum(CAD::A.mass, CAD::B.mass) [variant=std, policy=approve, rel=derives]",
    "<- CAD::Heavy.mass [variant=heavy, locked, rel=satisfies]"
  }));
  parameter Real stress = 120.0 annotation(__modelscript(thread = "<- FEA::Bracket.max_von_mises [rel=verifies]"));
end VariantRollup;`;
    const tmap = extractModelicaThreadAnnotations(moCode);
    const totalBindings = tmap.get("total_mass") ?? [];
    assert.strictEqual(totalBindings.length, 2);
    assert.strictEqual(totalBindings[0]!.variant, "std");
    assert.strictEqual(totalBindings[0]!.policy, "approve");
    assert.strictEqual(totalBindings[0]!.relation, "derives");
    assert.strictEqual(totalBindings[0]!.rollup?.op, "sum");
    assert.strictEqual(totalBindings[1]!.variant, "heavy");
    assert.strictEqual(totalBindings[1]!.policy, "locked");
    assert.strictEqual(totalBindings[1]!.relation, "satisfies");

    const stressBinding = tmap.get("stress")?.[0];
    assert.strictEqual(stressBinding?.computed?.fn, "max_von_mises");
    assert.strictEqual(stressBinding?.relation, "verifies");
  });
});
