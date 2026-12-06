// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseMatlab } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("Classic MATLAB M-File Parser", () => {
  it("parses the Lorenz ODE RHS example function cleanly", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-lorenz-rhs", "lorenz_rhs.m"), "utf-8");
    const program = parseMatlab(src, "lorenz_rhs.m");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.isFunctionFile, true);
    assert.strictEqual(program.functions.length, 1);

    const fn = program.functions[0]!;
    assert.strictEqual(fn.name, "lorenz_rhs");
    assert.deepStrictEqual(fn.outputs, ["dxdt"]);
    assert.deepStrictEqual(fn.inputs, ["t", "x"]);
    assert.strictEqual(fn.hasExplicitEnd, true);
    assert.ok(program.parameters.includes("sigma"));
    assert.ok(program.parameters.includes("rho"));
    assert.ok(program.parameters.includes("beta"));
    assert.ok(program.comments.length >= 1);
  });

  it("parses the PID step control script example with for-loop", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-pid-step", "pid_step.m"), "utf-8");
    const program = parseMatlab(src, "pid_step.m");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.isFunctionFile, false);
    assert.strictEqual(program.functions.length, 0);
    assert.ok(program.statements.some((s) => s.kind === "for" && s.iterator === "k"));
    assert.ok(program.parameters.includes("kp"));
    assert.ok(program.parameters.includes("dt"));
    assert.ok(program.variables.includes("y"));
    assert.ok(program.variables.includes("u"));
  });

  it("parses matrix literals, transpose vs string literals, control flow, and ode45 calls", () => {
    const src = `
% Solve Van der Pol via ode45
A = [1 2; 3 4];
B = A';
label = 'Van der Pol';
if B(1, 1) > 0
  [t, y] = ode45('vdp_rhs', [0 20], [2; 0]);
elseif B(1, 1) == 0
  disp('zero');
else
  y = 0;
end
while length(t) < 1
  break;
end
`;
    const program = parseMatlab(src, "driver.m");
    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.odeCalls.length, 1);
    assert.strictEqual(program.odeCalls[0]!.solver, "ode45");
    assert.strictEqual(program.odeCalls[0]!.rhsName, "vdp_rhs");

    const assignA = program.statements.find((s) => s.kind === "assign" && s.target === "A");
    assert.ok(assignA && assignA.kind === "assign" && assignA.expr.kind === "matrix");
    assert.strictEqual(assignA.expr.rows.length, 2);
    assert.strictEqual(assignA.expr.rows[0]!.length, 2);

    const assignB = program.statements.find((s) => s.kind === "assign" && s.target === "B");
    assert.ok(assignB && assignB.kind === "assign" && assignB.expr.kind === "transpose");

    const assignLabel = program.statements.find((s) => s.kind === "assign" && s.target === "label");
    assert.ok(assignLabel && assignLabel.kind === "assign" && assignLabel.expr.kind === "string");
    assert.strictEqual(assignLabel.expr.value, "Van der Pol");
  });
});
