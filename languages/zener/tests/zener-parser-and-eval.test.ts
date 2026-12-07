// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateZener } from "../src/evaluator.js";
import { parseZener } from "../src/parser/zener-parser.js";

describe("@modelscript/zener — Starlark Parser & Sandboxed Elaborator", () => {
  it("parses and elaborates Starlark loops, functions, conditionals, @stdlib loads, io/config, and check()", () => {
    const zenSource = `
load("@stdlib/generics/Resistor.zen", "Resistor")
load("@stdlib/generics/Led.zen", "Led")
load("@stdlib/interfaces.zen", "Power", "Ground", "Net", "I2C")

vcc = Power("3V3", voltage="3.3V")
gnd = Ground("GND")
bus = I2C("sensor_i2c")
add_pullups = config("add_pullups", bool, default=True)
channels = config("channels", int, default=3)

def add_led_channel(idx, rail, ret):
    anode = Net("LED_A_{}".format(idx))
    Resistor(name="R_LED_{}".format(idx), value="1k", package="0603", P1=rail, P2=anode)
    Led(name="D_LED_{}".format(idx), value="GREEN", package="0603", A=anode, K=ret)

for i in range(channels):
    add_led_channel(i, vcc, gnd)

if add_pullups:
    Resistor(name="R_SDA", value="4.7k", package="0603", P1=vcc, P2=bus.SDA)
    Resistor(name="R_SCL", value="4.7k", package="0603", P1=vcc, P2=bus.SCL)

check(channels >= 1, "At least one LED channel required")
`;

    const ast = parseZener(zenSource);
    assert.ok(ast.statements.length >= 8);

    const elab = evaluateZener(zenSource, { moduleName: "LedArrayBoard" });
    assert.equal(elab.moduleName, "LedArrayBoard");
    // 3 * (R + LED) + 2 pullups = 8 components
    assert.equal(elab.components.length, 8);
    assert.ok(elab.components.some((c) => c.refDes === "R_LED_0" && c.physicalValue?.nominal === 1000));
    assert.ok(elab.components.some((c) => c.refDes === "R_SDA" && c.connections["P2"] === "sensor_i2c_SDA"));
    assert.equal(elab.checks.length, 1);
    assert.equal(elab.checks[0]?.passed, true);
    assert.equal(
      elab.diagnostics.filter((d) => d.severity === "error").length,
      0,
      `Unexpected errors: ${JSON.stringify(elab.diagnostics)}`,
    );
  });

  it("elaborates hierarchical Module() subcircuits with io() and config() overrides", () => {
    const subDivider = `
vin = io("vin", Power)
vout = io("vout", Net)
gnd = io("gnd", Ground)
r_val = config("r_val", str, default="10k")
Resistor(name="R_TOP", value=r_val, P1=vin, P2=vout)
Resistor(name="R_BOT", value=r_val, P1=vout, P2=gnd)
`;
    const topBoard = `
v5 = Power("5V", voltage="5V")
gnd = Ground("GND")
mid = Net("V_MID")
Divider = Module("./divider.zen")
Divider(name="div1", vin=v5, vout=mid, gnd=gnd, r_val="4.7k")
`;

    const elab = evaluateZener(topBoard, {
      moduleName: "TopPower",
      files: { "./divider.zen": subDivider },
    });

    assert.equal(elab.components.length, 2);
    assert.ok(elab.components.some((c) => c.refDes === "div1_R_TOP" && c.value === "4.7k"));
    assert.ok(elab.components.some((c) => c.refDes === "div1_R_BOT" && c.connections["P1"] === "V_MID"));
  });

  it("enforces sandbox loop/step budgets cleanly (Z3001)", () => {
    const hugeLoop = `
for i in range(10000):
    x = i * 2
`;
    const elab = evaluateZener(hugeLoop, { maxSteps: 200, maxLoopIterations: 500 });
    assert.ok(elab.diagnostics.some((d) => d.code === "Z3001"));
  });
});
