// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerZenerToDAE } from "../src/dae/dae-lower.js";
import { lintZener } from "../src/lints/index.js";
import { compileZenerToPcb } from "../src/pcb-compile.js";

const RC_FILTER_ZEN = `
load("@stdlib/generics/Resistor.zen", "Resistor")
load("@stdlib/generics/Capacitor.zen", "Capacitor")

vin = Power("VCC_3V3", voltage="3.3V")
vout = Net("V_FILT")
gnd = Ground("GND")

Resistor(name="R1", value="1k", package="0603", P1=vin, P2=vout)
Capacitor(name="C1", value="100nF", package="0603", P1=vout, P2=gnd)
Capacitor(name="C_BULK", value="10uF", package="0805", P1=vin, P2=gnd)
`;

describe("@modelscript/zener — MNA DAE Lowering, Lints & PCB Compilation", () => {
  it("lowers a Zener RC circuit into linear-memory DAEBuilder MNA equations", () => {
    const dae = lowerZenerToDAE(RC_FILTER_ZEN, { moduleName: "RcFilter" });
    assert.equal(dae.groundNet, "GND");
    assert.equal(dae.nodeCount, 3);
    assert.equal(dae.loweredComponentCount, 3);
    assert.ok(dae.arena.varCount >= 6);
    assert.ok(dae.arena.eqCount >= 6);
  });

  it("compiles Zener Starlark code into a placed, autorouted, DRC-verified PCBLayout", () => {
    const compiled = compileZenerToPcb(RC_FILTER_ZEN, {
      moduleName: "RcFilterBoard",
      boardWidthMm: 45,
      boardHeightMm: 35,
      seed: 42,
    });

    assert.equal(compiled.layout.netlist.components.length, 3);
    assert.ok(compiled.layout.pads.length >= 6);
    assert.ok(compiled.layout.traces.length > 0);
    assert.equal(compiled.placementReport.overlapCount, 0);
    assert.ok(compiled.drcReport.totalChecks > 0);
  });

  it("reports dangling nets (Z4002) and failed design checks (Z4001)", () => {
    const badZen = `
vcc = Power("3V3")
orphan = Net("ORPHAN_SIG")
Resistor(name="R1", value="10k", P1=vcc, P2=orphan)
check(False, "Supply tolerance out of bounds")
`;
    const diags = lintZener(badZen);
    assert.ok(diags.some((d) => d.code === "Z4001"));
    assert.ok(diags.some((d) => d.code === "Z4002"));
  });
});
