// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAtopile } from "../src/parser/atopile-parser.js";
import { compileAtopileToPcb } from "../src/pcb-compile.js";
import { applyIncrementalAtopileEco, compileAtopileToSchematicModel } from "../src/schematic-and-eco.js";

describe("@modelscript/atopile — Schematic Model & Incremental ECO", () => {
  it("compiles .ato modules into a grid-placed AtopileSchematicModel with pin stubs, power/GND labels, and Manhattan wires", () => {
    const subModule = parseAtopile(`
module RcStage:
    signal vin
    signal vout
    signal gnd
    r_s = new Resistor
    c_s = new Capacitor
    r_s.resistance = 1kohm +/- 1%
    r_s.footprint = "0603"
    c_s.capacitance = 100nF +/- 10%
    c_s.footprint = "0603"
    vin ~> r_s ~> vout
    vout ~> c_s ~> gnd
`);

    const source = `
component LdoRegulator:
    pin vin
    pin gnd
    pin vout

module SensorPowerBoard:
    signal vbus_5v
    signal vcc_3v3
    signal gnd
    signal sig_in
    signal sig_filt

    u_reg = new LdoRegulator
    r_pull = new Resistor
    c_out = new Capacitor
    filt = new RcStage

    u_reg.footprint = "SOT-23"
    r_pull.resistance = 10kohm +/- 1%
    r_pull.footprint = "0603"
    c_out.capacitance = 1uF +/- 10%
    c_out.footprint = "0603"

    u_reg.vin ~ vbus_5v
    u_reg.gnd ~ gnd
    u_reg.vout ~ vcc_3v3
    vcc_3v3 ~> c_out ~> gnd

    sig_in ~ filt.vin
    sig_filt ~ filt.vout
    gnd ~ filt.gnd
    vcc_3v3 ~> r_pull ~> sig_filt
`;

    const model = compileAtopileToSchematicModel(source, {
      title: "SensorPowerSchematic",
      importedFiles: { "rc_stage.ato": subModule },
    });

    assert.equal(model.title, "SensorPowerSchematic");
    assert.equal(model.symbols.length, 5);

    const byRef = new Map(model.symbols.map((s) => [s.refDes, s]));
    const uReg = byRef.get("u_reg");
    assert.ok(uReg);
    assert.equal(uReg.libId, "Atopile:LdoRegulator");
    assert.equal(uReg.footprint, "SOT-23");
    assert.equal(uReg.pins.length, 3);

    const rPull = byRef.get("r_pull");
    assert.ok(rPull);
    assert.equal(rPull.libId, "Device:R");
    assert.equal(rPull.footprint, "0603");
    assert.equal(rPull.pins.length, 2);

    // Every symbol has a distinct grid coordinate
    const coords = new Set(model.symbols.map((s) => `${s.xMm},${s.yMm}`));
    assert.equal(coords.size, model.symbols.length);

    // Power/GND labels vs signal labels
    const powerLabels = model.labels.filter((l) => l.isPower);
    const signalLabels = model.labels.filter((l) => !l.isPower);
    assert.ok(powerLabels.some((l) => l.net === "gnd"));
    assert.ok(powerLabels.some((l) => l.net === "vcc_3v3"));
    assert.ok(powerLabels.some((l) => l.net === "vbus_5v"));
    assert.ok(signalLabels.some((l) => l.net === "sig_filt"));

    // All wires must have >= 2 points and strictly orthogonal (horizontal/vertical) segments
    assert.ok(model.wires.length > 0);
    for (const wire of model.wires) {
      assert.ok(wire.points.length >= 2, `Wire for net ${wire.net} should have >= 2 points`);
      for (let i = 0; i + 1 < wire.points.length; i++) {
        const a = wire.points[i]!;
        const b = wire.points[i + 1]!;
        const isHoriz = Math.abs(a[1] - b[1]) < 1e-6;
        const isVert = Math.abs(a[0] - b[0]) < 1e-6;
        assert.ok(
          isHoriz || isVert,
          `Wire segment on net '${wire.net}' is not orthogonal: (${a[0]},${a[1]}) -> (${b[0]},${b[1]})`,
        );
      }
    }

    // Multi-pin signal net `sig_filt` has Manhattan routing beyond just 1-segment stubs
    const sigFiltWires = model.wires.filter((w) => w.net === "sig_filt");
    assert.ok(sigFiltWires.length >= 4);
  });

  it("applies incremental ECO to add components/nets while preserving existing placements, pads, and unmodified traces", () => {
    const v1Source = `
module EcoBoard:
    signal sig_a
    signal sig_b
    signal sig_c

    r1 = new Resistor
    r2 = new Resistor
    r3 = new Resistor
    r4 = new Resistor

    r1.resistance = 1kohm +/- 1%
    r1.footprint = "0603"
    r2.resistance = 2.2kohm +/- 1%
    r2.footprint = "0603"
    r3.resistance = 4.7kohm +/- 1%
    r3.footprint = "0603"
    r4.resistance = 10kohm +/- 1%
    r4.footprint = "0603"

    r1.p1 ~ r2.p1 ~ sig_a
    r1.p2 ~ r2.p2 ~ sig_b
    r3.p1 ~ r4.p1 ~ sig_c
`;

    const v1 = compileAtopileToPcb(v1Source, {
      boardWidthMm: 45,
      boardHeightMm: 35,
      seed: 42,
    });
    assert.ok(v1.layout.traces.length > 0);
    const sigATracesBefore = v1.layout.traces.filter((t) => t.net === "sig_a");
    assert.ok(sigATracesBefore.length > 0, "Expected routed traces on sig_a in v1");

    const prevPlacementByRef = new Map(v1.layout.netlist.components.map((c) => [c.name, { ...c.placement! }]));
    const prevPadsByRef = new Map<string, typeof v1.layout.pads>();
    for (const pad of v1.layout.pads) {
      const list = prevPadsByRef.get(pad.component) ?? [];
      list.push(pad);
      prevPadsByRef.set(pad.component, list);
    }

    // Add r5 & r6 and a new net sig_d leaving sig_a, sig_b, sig_c untouched
    const v2Source = `
module EcoBoard:
    signal sig_a
    signal sig_b
    signal sig_c
    signal sig_d

    r1 = new Resistor
    r2 = new Resistor
    r3 = new Resistor
    r4 = new Resistor
    r5 = new Resistor
    r6 = new Resistor

    r1.resistance = 1kohm +/- 1%
    r1.footprint = "0603"
    r2.resistance = 2.2kohm +/- 1%
    r2.footprint = "0603"
    r3.resistance = 4.7kohm +/- 1%
    r3.footprint = "0603"
    r4.resistance = 10kohm +/- 1%
    r4.footprint = "0603"
    r5.resistance = 330ohm +/- 1%
    r5.footprint = "0603"
    r6.resistance = 470ohm +/- 1%
    r6.footprint = "0603"

    r1.p1 ~ r2.p1 ~ sig_a
    r1.p2 ~ r2.p2 ~ sig_b
    r3.p1 ~ r4.p1 ~ sig_c
    r5.p1 ~ r6.p1 ~ sig_d
`;

    const eco = applyIncrementalAtopileEco(v1.layout, v2Source, { seed: 42 });

    assert.deepEqual(eco.ecoSummary.preservedComponents, ["r1", "r2", "r3", "r4"]);
    assert.deepEqual(eco.ecoSummary.addedComponents, ["r5", "r6"]);
    assert.deepEqual(eco.ecoSummary.removedComponents, []);
    assert.ok(eco.ecoSummary.addedNets.includes("sig_d"));
    assert.deepEqual(eco.ecoSummary.removedNets, []);
    assert.ok(eco.ecoSummary.preservedTraces > 0);

    // Every preserved component kept its exact placement coordinates and angle
    for (const ref of eco.ecoSummary.preservedComponents) {
      const newComp = eco.layout.netlist.components.find((c) => c.name === ref);
      const oldPl = prevPlacementByRef.get(ref);
      assert.ok(newComp?.placement && oldPl);
      assert.equal(newComp.placement.x, oldPl.x);
      assert.equal(newComp.placement.y, oldPl.y);
      assert.equal(newComp.placement.angle, oldPl.angle);

      const newPads = eco.layout.pads.filter((p) => p.component === ref);
      const oldPads = prevPadsByRef.get(ref) ?? [];
      assert.equal(newPads.length, oldPads.length);
      for (let i = 0; i < oldPads.length; i++) {
        assert.deepEqual(newPads[i]!.center, oldPads[i]!.center);
      }
    }

    // Newly added component r5 was placed inside board bounds without overlap
    const r5Comp = eco.layout.netlist.components.find((c) => c.name === "r5");
    assert.ok(r5Comp?.placement);
    assert.ok(r5Comp.placement.x > 0 && r5Comp.placement.x < 45);
    assert.ok(r5Comp.placement.y > 0 && r5Comp.placement.y < 35);
    assert.equal(eco.placementReport.overlapCount, 0);
    assert.equal(eco.placementReport.outOfBoundsCount, 0);

    // Existing traces on unmodified net `sig_a` remained intact, and `sig_d` was routed
    const sigATracesAfter = eco.layout.traces.filter((t) => t.net === "sig_a");
    assert.deepEqual(sigATracesAfter, sigATracesBefore);
    assert.ok(eco.routeReport?.routedNets.includes("sig_d"));
    assert.ok(eco.layout.traces.some((t) => t.net === "sig_d"));

    const drcErrors = eco.drcReport.violations.filter((v) => v.severity === "error");
    assert.equal(drcErrors.length, 0, `ECO produced DRC errors: ${JSON.stringify(drcErrors)}`);
  });

  it("removes deleted components and traces of deleted nets during incremental ECO", () => {
    const v1Source = `
module RemovalEco:
    signal sig_keep
    signal sig_drop

    r1 = new Resistor
    r2 = new Resistor
    r3 = new Resistor
    r4 = new Resistor

    r1.footprint = "0603"
    r2.footprint = "0603"
    r3.footprint = "0603"
    r4.footprint = "0603"

    r1.p1 ~ r2.p1 ~ sig_keep
    r3.p1 ~ r4.p1 ~ sig_drop
`;

    const v1 = compileAtopileToPcb(v1Source, {
      boardWidthMm: 40,
      boardHeightMm: 30,
      seed: 11,
    });
    const keepTracesBefore = v1.layout.traces.filter((t) => t.net === "sig_keep");
    assert.ok(keepTracesBefore.length > 0);
    assert.ok(v1.layout.traces.some((t) => t.net === "sig_drop"));

    const v2Source = `
module RemovalEco:
    signal sig_keep

    r1 = new Resistor
    r2 = new Resistor

    r1.footprint = "0603"
    r2.footprint = "0603"

    r1.p1 ~ r2.p1 ~ sig_keep
`;

    const eco = applyIncrementalAtopileEco(v1.layout, v2Source, { seed: 11 });

    assert.deepEqual(eco.ecoSummary.preservedComponents, ["r1", "r2"]);
    assert.deepEqual(eco.ecoSummary.addedComponents, []);
    assert.deepEqual(eco.ecoSummary.removedComponents, ["r3", "r4"]);
    assert.deepEqual(eco.ecoSummary.addedNets, []);
    assert.ok(eco.ecoSummary.removedNets.includes("sig_drop"));
    assert.equal(eco.ecoSummary.preservedTraces, keepTracesBefore.length);
    assert.equal(eco.routeReport, undefined);

    assert.equal(
      eco.layout.pads.some((p) => p.component === "r3" || p.component === "r4"),
      false,
    );
    assert.equal(
      eco.layout.traces.some((t) => t.net === "sig_drop"),
      false,
    );
    assert.deepEqual(eco.layout.traces, keepTracesBefore);
    assert.equal(eco.drcReport.violations.filter((v) => v.severity === "error").length, 0);
  });
});
