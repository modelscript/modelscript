// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MatlabErrorCode, lintMatlab } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("Classic MATLAB M-File Static Lints", () => {
  it("reports zero diagnostics on both valid Classic MATLAB examples", () => {
    const lorenzSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-lorenz-rhs", "lorenz_rhs.m"), "utf-8");
    const pidSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-pid-step", "pid_step.m"), "utf-8");

    assert.deepStrictEqual(lintMatlab(lorenzSrc), []);
    assert.deepStrictEqual(lintMatlab(pidSrc), []);
  });

  it("reports MAT1002 unclosed block and MAT1003 unmatched end", () => {
    const unclosed = `
for k = 1:5
  x = k;
`;
    const diagsUnclosed = lintMatlab(unclosed);
    assert.ok(diagsUnclosed.some((d) => d.id === MatlabErrorCode.UNCLOSED_BLOCK.id));

    const unmatched = `
x = 1;
end
`;
    const diagsUnmatched = lintMatlab(unmatched);
    assert.ok(diagsUnmatched.some((d) => d.id === MatlabErrorCode.UNMATCHED_END.id));
  });

  it("reports MAT2001 duplicate function, MAT2002 undefined symbol, MAT3001 matrix mismatch, MAT3002 ode call, and MAT4001 unassigned output", () => {
    const src = `
function y = f(a)
  z = missing_var + 1;
end

function w = f(b)
  M = [1 2; 3];
  [t, sol] = ode45('f');
  w = M(1, 1);
end
`;
    const diags = lintMatlab(src);
    assert.ok(diags.some((d) => d.id === MatlabErrorCode.UNDEFINED_SYMBOL.id));
    assert.ok(diags.some((d) => d.id === MatlabErrorCode.UNASSIGNED_FUNCTION_OUTPUT.id));
    assert.ok(diags.some((d) => d.id === MatlabErrorCode.DUPLICATE_FUNCTION.id));
    assert.ok(diags.some((d) => d.id === MatlabErrorCode.INCONSISTENT_MATRIX_ROW.id));
    assert.ok(diags.some((d) => d.id === MatlabErrorCode.INVALID_ODE_SOLVER_CALL.id));
  });
});
