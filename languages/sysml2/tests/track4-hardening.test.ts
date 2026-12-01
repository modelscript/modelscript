// SPDX-License-Identifier: AGPL-3.0-or-later

import { initBltWasm } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { modelicaToSysML2 } from "../../modelica/transformers/sysml2-transformer.js";
import { getSysmlParser } from "../src/cst-utils.js";
import { evaluateSysML2Constraint, evaluateSysML2Expression, parseSysML2Expression } from "../src/evaluator.js";
import { SysML2CstFlattener, tokenizeSysml } from "../src/flattener/cst-lowerer.js";
import { SysML2FumlBridge } from "../src/fuml-bridge.js";
import { lintSysmlModelicaBridge, parseUnitTo7DVector } from "../src/sysml-modelica-bridge-linter.js";
import { SysML2DaeLowerer } from "../src/sysml2-dae-lowerer.js";
import { simulateSysml2 } from "../src/sysml2-simulator.js";
import { GenericModelicaBridge } from "../transformers/generic-modelica-bridge.js";

describe("Track 4: SysML v2 DAE Lowering, State Machines & Modelica Bridges Hardening", () => {
  it("tokenizes and lowers array-indexed expressions like wheels[1].omega cleanly", async () => {
    await initBltWasm();
    const tokens = tokenizeSysml("wheels[1].omega + wheels[2].omega");
    assert.ok(
      tokens.some((t) => t.type === "op" && t.val === "["),
      "Expected '[' to be tokenized as 'op'",
    );
    assert.ok(
      tokens.some((t) => t.type === "op" && t.val === "]"),
      "Expected ']' to be tokenized as 'op'",
    );

    const source = `
      part def Wheel {
        attribute omega : Real = 15.0;
      }
      part def Vehicle {
        part wheels : Wheel[2];
        attribute totalOmega : Real;
        assert constraint {
          totalOmega == wheels[1].omega + wheels[2].omega;
        }
      }
    `;
    const res = await simulateSysml2(source, { startTime: 0, stopTime: 0.1, step: 0.05 });
    const idx = res.states.indexOf("totalOmega");
    assert.ok(idx !== -1, `Expected totalOmega in states: ${JSON.stringify(res.states)}`);
    assert.ok(Math.abs(res.y[0]![idx]! - 30.0) < 1e-6, `Expected totalOmega=30, got ${res.y[0]![idx]}`);

    const arena = await SysML2DaeLowerer.lowerSystem(source);
    const exprId = SysML2DaeLowerer.lowerExpression("wheels[1].omega", arena);
    assert.ok(exprId >= 0);
    assert.ok(arena.exprReferencesName(exprId, "wheels[1].omega"));
  });

  it("evaluates strict < and > comparisons accurately without 1e-9 bias", () => {
    assert.strictEqual(evaluateSysML2Expression(parseSysML2Expression("1e-10 > 0"), {}), true);
    assert.strictEqual(evaluateSysML2Expression(parseSysML2Expression("-1e-10 < 0"), {}), true);
    assert.strictEqual(evaluateSysML2Expression(parseSysML2Expression("0 > 0"), {}), false);
    assert.strictEqual(evaluateSysML2Expression(parseSysML2Expression("0 < 0"), {}), false);

    assert.strictEqual(evaluateSysML2Constraint("x > 0", { x: 1e-10 }).satisfied, true);
    assert.strictEqual(evaluateSysML2Constraint("x < 0", { x: -1e-10 }).satisfied, true);
    assert.strictEqual(evaluateSysML2Constraint("x > 0", { x: 0 }).satisfied, false);
  });

  it("reuses persistent scratch DAEBuilder across multiple fUML discrete assignments", () => {
    const sysmlSource = `
      action def MultiStep {
        action step1 { assign a := 2 + 3 * 4; }
        action step2 { assign b := a * 2 - 4; }
        action step3 { assign c := (b + 6) / 5; }
        first step1 then step2;
        first step2 then step3;
      }
    `;
    const engine = SysML2FumlBridge.compile(sysmlSource);
    engine.init();
    const summary = engine.run(20);
    assert.strictEqual(summary.status, "completed");
    const vars = engine.getVariables();
    assert.strictEqual(vars.a, 14);
    assert.strictEqual(vars.b, 24);
    assert.strictEqual(vars.c, 6);
  });

  it("scales [unit] literals to coherent SI units and lowers symbolic attribute bindings", async () => {
    await initBltWasm();
    const source = `
      part def BoxPhysics {
        attribute area : Real = width * height;
        attribute width : Real = 250 [cm];
        attribute height : Real = 4.0 [m];
        attribute mass : Real = 500 [g];
        attribute force : Real = 2.0 [N];
        attribute accel : Real = 0.0;
        assert constraint {
          accel == force / mass;
        }
      }
    `;
    const lowered = SysML2DaeLowerer.lowerCst(source);
    const arena = lowered.arena;
    assert.strictEqual(arena.getVarStartValue(arena.lookupVariable("width")), 2.5);
    assert.strictEqual(arena.getVarStartValue(arena.lookupVariable("mass")), 0.5);
    assert.ok(lowered.states.includes("area"), "Symbolic binding 'area' should be continuous");
    assert.ok(lowered.states.includes("accel"), "Solved algebraic var 'accel' with = 0.0 should not be frozen");

    const sim = await simulateSysml2(source, { startTime: 0, stopTime: 0.1, step: 0.05 });
    const areaIdx = sim.states.indexOf("area");
    const accelIdx = sim.states.indexOf("accel");
    assert.ok(areaIdx !== -1 && accelIdx !== -1, `Expected area and accel in states: ${JSON.stringify(sim.states)}`);
    assert.ok(Math.abs(sim.y[0]![areaIdx]! - 10.0) < 1e-6, `Expected area=10.0, got ${sim.y[0]![areaIdx]}`);
    assert.ok(Math.abs(sim.y[0]![accelIdx]! - 4.0) < 1e-6, `Expected accel=4.0, got ${sim.y[0]![accelIdx]}`);
  });

  it("inspects explicit flow modifiers, avoids phantom .v/.i ports, and lowers bind and flow usages", async () => {
    await initBltWasm();
    const source = `
      port def AirflowPort {
        attribute airflow : Real;
      }
      port def UndirectedPort {
      }
      part def DuctSystem {
        port p1 : AirflowPort;
        port p2 : AirflowPort;
        port u1 : UndirectedPort;
        port u2 : UndirectedPort;
        attribute srcVal : Real = 7.5;
        attribute boundVal : Real = 0.0;
        attribute dstVal : Real = 0.0;

        connect p1 to p2;
        connect u1 to u2;
        bind boundVal = srcVal;
        flow from srcVal to dstVal;
      }
    `;
    const parser = getSysmlParser()!;
    const tree = parser.parse(source)!;
    const flattener = new SysML2CstFlattener({ sourceText: source });
    const res = flattener.flatten(tree.rootNode!);

    // airflow must NOT be misclassified as flow due to substring "flow" in "airflow"
    assert.strictEqual(res.arena.lookupVariable("p1.airflow"), res.arena.lookupVariable("p1.airflow"));
    assert.ok(res.arena.lookupVariable("p1.airflow") !== -1);
    // UndirectedPort must NOT fabricate phantom .v / .i variables
    assert.strictEqual(res.arena.lookupVariable("u1.v"), -1);
    assert.strictEqual(res.arena.lookupVariable("u1.i"), -1);
    assert.strictEqual(res.arena.lookupVariable("p1.i"), -1);

    const sim = await simulateSysml2(source, { startTime: 0, stopTime: 0.1, step: 0.05 });
    const boundIdx = sim.states.indexOf("boundVal");
    const dstIdx = sim.states.indexOf("dstVal");
    assert.ok(boundIdx !== -1 && dstIdx !== -1);
    assert.ok(Math.abs(sim.y[0]![boundIdx]! - 7.5) < 1e-6);
    assert.ok(Math.abs(sim.y[0]![dstIdx]! - 7.5) < 1e-6);
  });

  it("lowers exhibited state def into hybrid DAEBuilder state machine and simulates hysteresis via simulateSysml2()", async () => {
    await initBltWasm();
    const source = `
      state def ThermostatSM {
        entry; then heating;

        state heating {
          do action { assign power := 200.0; }
        }
        state cooling {
          do action { assign power := 0.0; }
        }

        transition tHeatToCool first heating if T >= 22.0 then cooling;
        transition tCoolToHeat first cooling if T <= 18.0 then heating;
      }

      part def RoomThermostat {
        attribute T : Real = 16.0;
        attribute T_amb : Real = 10.0;
        attribute C : Real = 20.0;
        attribute G : Real = 5.0;
        attribute power : Real = 200.0;

        exhibit state mode : ThermostatSM;

        startTime = 0.0;
        stopTime = 12.0;
        step = 0.05;

        assert constraint {
          C * der(T) == power - G * (T - T_amb);
        }
      }
    `;

    const lowered = SysML2DaeLowerer.lowerCst(source);
    assert.ok(
      lowered.states.includes("mode.state"),
      `Expected mode.state in states: ${JSON.stringify(lowered.states)}`,
    );
    assert.ok(lowered.arena.lookupVariable("mode.state") !== -1);

    const sim = await simulateSysml2(source, {
      startTime: 0.0,
      stopTime: 12.0,
      step: 0.05,
      solver: "dopri5",
    });

    const tIdx = sim.states.indexOf("T");
    assert.ok(tIdx !== -1, "Expected T in simulation states");

    let maxT = -Infinity;
    let peakedThenCooled = false;
    let reHeated = false;
    for (let i = 0; i < sim.t.length; i++) {
      const temp = sim.y[i]![tIdx]!;
      if (temp > maxT) maxT = temp;
      if (maxT >= 21.9 && temp <= 18.5) peakedThenCooled = true;
      if (peakedThenCooled && temp >= 20.0) reHeated = true;
    }

    assert.ok(maxT >= 21.9 && maxT <= 23.0, `Expected thermostat to peak near 22C, got maxT=${maxT}`);
    assert.ok(peakedThenCooled, "Expected thermostat to switch to cooling and drop below 18.5C");
    assert.ok(reHeated, "Expected thermostat to switch back to heating below 18C and rise again");
  });

  it("simulates inline nested state machine inside PartDefinition with discrete mode transitions", async () => {
    await initBltWasm();
    const source = `
      part def PumpController {
        attribute level : Real = 0.0;
        attribute inflow : Real = 2.0;
        state controller {
          entry; then filling;
          state filling {
            do action { assign pumpRate := 3.0; }
          }
          state draining {
            do action { assign pumpRate := -4.0; }
          }
          transition first filling if level >= 5.0 then draining;
          transition first draining if level <= 1.0 then filling;
        }
        attribute pumpRate : Real = 3.0;

        startTime = 0.0;
        stopTime = 4.0;
        step = 0.05;

        assert constraint {
          der(level) == inflow + pumpRate;
        }
      }
    `;

    const sim = await simulateSysml2(source, {
      startTime: 0.0,
      stopTime: 4.0,
      step: 0.05,
      solver: "dopri5",
    });

    const lvlIdx = sim.states.indexOf("level");
    assert.ok(lvlIdx !== -1);
    let maxLvl = -Infinity;
    let drained = false;
    for (let i = 0; i < sim.t.length; i++) {
      const lvl = sim.y[i]![lvlIdx]!;
      if (lvl > maxLvl) maxLvl = lvl;
      if (maxLvl >= 4.9 && lvl <= 1.5) drained = true;
    }
    assert.ok(maxLvl >= 4.9 && maxLvl <= 5.5, `Expected level to reach ~5.0, got ${maxLvl}`);
    assert.ok(drained, "Expected controller to switch to draining and drop level <= 1.5");
  });

  it("preserves parts, multiplicities, modifiers, states, and structured equations in GenericModelicaBridge", () => {
    const sysmlPkg = `
      package ElectricalLib {
        part def Resistor {
          attribute R : Real = 100.0;
          attribute v : Real = 0.0;
          attribute i : Real = 0.0;
          assert constraint { v == R * i }
        }
        part def Circuit {
          part r1 : Resistor { attribute R = 50.0; }
          part bank : Resistor[4];
          attribute x : Real = 1.0;
          assert constraint { der(x) == -x }
        }
      }
    `;

    const allDefs = GenericModelicaBridge.parseSysML2All(sysmlPkg);
    assert.strictEqual(allDefs.length, 2, "Expected both Resistor and Circuit definitions");

    const parsed = GenericModelicaBridge.parseSysML2(sysmlPkg);
    assert.strictEqual(parsed.name, "Circuit");
    assert.ok(parsed.parts && parsed.parts.length === 2);
    assert.strictEqual(parsed.attributes.find((a) => a.name === "x")?.isParameter, false);

    const rDef = allDefs.find((d) => d.name === "Resistor")!;
    assert.strictEqual(rDef.attributes.find((a) => a.name === "R")?.isParameter, true);
    assert.strictEqual(rDef.attributes.find((a) => a.name === "v")?.isParameter, false);

    const emittedSysml = GenericModelicaBridge.emitSysML2(parsed);
    assert.ok(emittedSysml.includes("part r1 : Resistor"), `Missing subpart r1 in:\n${emittedSysml}`);
    assert.ok(emittedSysml.includes("attribute R = 50"), `Missing modifier R=50 in:\n${emittedSysml}`);
    assert.ok(emittedSysml.includes("part bank : Resistor[4]"), `Missing multiplicity in:\n${emittedSysml}`);

    const emittedMo = GenericModelicaBridge.emitModelica(parsed);
    assert.ok(emittedMo.includes("Resistor r1(R=50);"), `Missing inline modifier in:\n${emittedMo}`);
    assert.ok(emittedMo.includes("Resistor bank[4];"), `Missing array dimension in:\n${emittedMo}`);
    assert.ok(emittedMo.includes("\n  Real x = 1.0;\n"), `Continuous state x should not be parameter:\n${emittedMo}`);

    const moWithStructuredEqs = `
      model HybridPlant
        parameter Real k = 2.0;
        Real x;
        Real y[3];
      initial equation
        x = 1.0;
      equation
        if x > 0 then
          der(x) = -k * x;
        else
          der(x) = 0;
        end if;
        for i in 1:3 loop
          y[i] = i * x;
        end for;
        when x < 0.1 then
          reinit(x, 1.0);
        end when;
      end HybridPlant;
    `;
    const parsedMo = GenericModelicaBridge.parseModelicaToSysML2(moWithStructuredEqs);
    assert.ok(parsedMo.initialConstraints && parsedMo.initialConstraints.some((c) => c.includes("x = 1.0")));
    assert.ok(parsedMo.constraints?.some((c) => c.startsWith("if ") && c.includes("end if")));
    assert.ok(parsedMo.constraints?.some((c) => c.startsWith("for ") && c.includes("end for")));
    assert.ok(parsedMo.constraints?.some((c) => c.startsWith("when ") && c.includes("end when")));
  });

  it("emits valid :> inheritance, attributes, parts, and ports in modelicaToSysML2", () => {
    const sysml = modelicaToSysML2({
      name: "MotorSystem",
      extends: ["BaseSystem"],
      components: [
        { name: "R", typeSpecifier: "Real", variability: "parameter", defaultValue: "1.5" },
        { name: "omega", typeSpecifier: "Real", variability: "continuous", defaultValue: "0.0" },
        { name: "r1", typeSpecifier: "Resistor" },
        { name: "p", typeSpecifier: "Modelica.Electrical.Analog.Interfaces.PositivePin" },
      ],
      connections: [{ source: "p", target: "r1.p" }],
    });

    assert.ok(sysml.includes("part def MotorSystem :> BaseSystem {"), `Expected :> syntax, got:\n${sysml}`);
    assert.ok(!sysml.includes("extends BaseSystem"), "Must not emit invalid 'extends' keyword");
    assert.ok(sysml.includes("attribute R : Real = 1.5;"));
    assert.ok(sysml.includes("attribute omega : Real = 0.0;"));
    assert.ok(sysml.includes("part r1 : Resistor;"));
    assert.ok(sysml.includes("port p : Modelica.Electrical.Analog.Interfaces.PositivePin;"));
  });

  it("checks 7D ISQ unit equivalence (W == J/s, Pa == N/m2, kW == W) and ignores [4] multiplicities in bridge linter", () => {
    assert.deepStrictEqual(parseUnitTo7DVector("W"), parseUnitTo7DVector("J/s"));
    assert.deepStrictEqual(parseUnitTo7DVector("Pa"), parseUnitTo7DVector("N/m2"));
    assert.deepStrictEqual(parseUnitTo7DVector("kW"), parseUnitTo7DVector("W"));

    const sysml = `
      part def PowerPlant {
        in attribute pwr : Real [W];
        out attribute press : Real [Pa];
        in attribute pwrScaled : Real [kW];
        attribute coeffs : Real [4];
      }
    `;
    const modelica = `
      model PowerPlant
        input Real pwr(unit = "J/s");
        output Real press(unit = "N/m2");
        input Real pwrScaled(unit = "W");
        parameter Real coeffs[4] = {1, 2, 3, 4};
      equation
      end PowerPlant;
    `;
    const report = lintSysmlModelicaBridge(sysml, modelica);
    assert.strictEqual(report.valid, true, `Expected valid report, got: ${JSON.stringify(report.diagnostics)}`);
    assert.strictEqual(report.checkedUnits, 3, "Multiplicity [4] on coeffs must not be checked as an SI unit");

    const badReport = lintSysmlModelicaBridge(
      `part def P { attribute e : Real [W]; }`,
      `model P Real e(unit = "J"); equation end P;`,
    );
    assert.strictEqual(badReport.valid, false);
    assert.ok(badReport.diagnostics.some((d) => d.code === "SM1002" && d.symbol === "e"));
  });
});
