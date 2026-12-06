// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseOmola } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/omola — Cleanroom OMOLA Parser", () => {
  it("parses the 01-thermal-tank/tank.om example with % comments and T' derivative", () => {
    const tankSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-thermal-tank", "tank.om"), "utf-8");
    const prog = parseOmola(tankSource, "tank.om");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.comments.length, 1);
    assert.equal(prog.classes.length, 1);

    const cls = prog.primaryClass!;
    assert.equal(cls.name, "ThermalTank");
    assert.equal(cls.superClass, "Model");
    assert.equal(cls.closed, true);
    assert.equal(cls.endName, "ThermalTank");
    assert.equal(cls.parameters.length, 3);
    assert.equal(cls.parameters[0]?.name, "C");
    assert.equal(cls.parameters[0]?.value, 4200.0);
    assert.equal(cls.variables.length, 2);
    assert.deepEqual(
      cls.variables.map((v) => v.name),
      ["T", "Qin"],
    );
    assert.equal(cls.equations.length, 2);
    assert.equal(cls.equations[0]?.isDifferential, true);
    assert.equal(cls.equations[1]?.isDifferential, false);
  });

  it("parses the 02-dc-motor/motor.omola example with TERMINAL Input and coupled derivatives", () => {
    const motorSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dc-motor", "motor.omola"), "utf-8");
    const prog = parseOmola(motorSource, "motor.omola");

    assert.equal(prog.parseDiagnostics.length, 0);
    const cls = prog.primaryClass!;
    assert.equal(cls.name, "DCMotor");
    assert.equal(cls.superClass, "Model");
    assert.equal(cls.parameters.length, 5);
    assert.equal(cls.terminals.length, 1);
    assert.equal(cls.terminals[0]?.name, "Vin");
    assert.equal(cls.terminals[0]?.causality, "input");
    assert.equal(cls.variables.length, 2);
    assert.equal(cls.equations.length, 2);
    assert.equal(cls.equations[0]?.isDifferential, true);
    assert.equal(cls.equations[1]?.isDifferential, true);
  });

  it("parses CLASS keyword, COMPONENT/SUBMODEL, and EVENT AT blocks", () => {
    const src = `
CLASS BouncingBall ISA Model;
  PARAMETER g = 9.81, e = 0.8;
  VARIABLE h, v;
  EQUATION
    h' = v;
    v' = -g;
  EVENT Bounce AT h <= 0.0 DO
    v := -e * v;
  END;
END BouncingBall;
`;
    const prog = parseOmola(src, "ball.om");
    assert.equal(prog.parseDiagnostics.length, 0);
    const cls = prog.primaryClass!;
    assert.equal(cls.hasClassKeyword, true);
    assert.equal(cls.events.length, 1);
    assert.equal(cls.events[0]?.name, "Bounce");
    assert.equal(cls.events[0]?.assignments.length, 1);
    assert.equal(cls.events[0]?.assignments[0]?.target, "v");
  });
});
