// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseModelicaModelForPanel } from "../src/ui/modelica-analysis.js";

describe("Modelica Panel Analysis Brace/Comment-Aware Parsing", () => {
  it("ignores comments/strings in class headers, extends, modifiers, Placement, and equation der()", () => {
    const code = `
/* Comment mentioning block FakeName and extends FakeBase; */
model RealCircuit "Circuit with // and der(fake) in description"
  // extends CommentedBase;
  extends Modelica.Icons.Example;
  model NestedSub
    extends NestedBase;
    Real z;
  end NestedSub;
  parameter Real R(final each min = 0.0) = 100 /* ohm */;
  Modelica.Electrical.Analog.Basic.Resistor r1(R = R) annotation(
    // origin={999, 999}
    Placement(transformation(origin = {-20, 40}, extent = {{-10, -10}, {10, 10}}))
  );
  Real x(start = 1.0);
  Real y(start = 0.0);
equation
  // der(y) = 999;
  der(x) = -x / R /* trailing comment */;
  y = x * 2 annotation(Documentation(info="der(ignored)"));
end RealCircuit;
`;
    const parsed = parseModelicaModelForPanel(code);
    assert.equal(parsed.classKind, "model");
    assert.equal(parsed.className, "RealCircuit");
    assert.equal(parsed.description, "Circuit with // and der(fake) in description");
    assert.deepEqual(
      parsed.extendsList.map((e) => e.baseClass),
      ["Modelica.Icons.Example"],
    );

    const rParam = parsed.components.find((c) => c.name === "R");
    assert.ok(rParam);
    assert.equal(rParam.variability, "parameter");
    assert.equal(rParam.bindingValue, "100");
    assert.deepEqual(rParam.modifiers, [{ name: "min", value: "0.0" }]);

    const r1 = parsed.components.find((c) => c.name === "r1");
    assert.ok(r1);
    assert.equal(r1.hasPlacement, true);
    assert.deepEqual(r1.origin, [-20, 40]);

    assert.equal(parsed.equations.length, 2);
    assert.deepEqual(parsed.equations[0]?.derivativeVars, ["x"]);
    assert.deepEqual(parsed.equations[1]?.derivativeVars, []);
    assert.ok(!parsed.equations[1]?.text.includes("annotation"));
    assert.deepEqual(parsed.blt.states, ["x"]);
  });
});
