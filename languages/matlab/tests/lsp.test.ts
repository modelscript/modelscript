// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { matlabIndexing } from "../src/indexing.js";
import { getMatlabCompletions, getMatlabDocumentSymbols, getMatlabHover, validateMatlab } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("Classic MATLAB LSP Services & MATPOWER Disambiguation", () => {
  it("avoids MATPOWER collisions in matlabIndexing.canIndex", () => {
    const lorenzSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-lorenz-rhs", "lorenz_rhs.m"), "utf-8");
    assert.strictEqual(matlabIndexing.canIndex("file:///lorenz_rhs.m", lorenzSrc), true);
    assert.strictEqual(matlabIndexing.canIndex("file:///script.m", "x = 1;\n"), true);
    assert.strictEqual(matlabIndexing.canIndex("file:///unknown.txt", lorenzSrc), true);

    // Must return false for MATPOWER case files
    assert.strictEqual(
      matlabIndexing.canIndex("file:///case9.m", "function mpc = case9\nmpc.baseMVA = 100;\nmpc.bus = [1 3];"),
      false,
    );
    assert.strictEqual(matlabIndexing.canIndex("file:///case3.m", "caseformat = '2';"), false);
    assert.strictEqual(matlabIndexing.canIndex("file:///other.m", "function mpc = custom_case()\nend"), false);
  });

  it("returns zero LSP diagnostics for valid M-files and diagnostics for invalid M-files", () => {
    const lorenzSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-lorenz-rhs", "lorenz_rhs.m"), "utf-8");
    assert.deepStrictEqual(validateMatlab(lorenzSrc, "lorenz_rhs.m"), []);

    const diags = validateMatlab("for i = 1:10\n  a = b_undefined;\n", "broken.m");
    assert.ok(diags.some((d) => d.code === "MAT1002"));
    assert.ok(diags.some((d) => d.code === "MAT2002"));
  });

  it("extracts hierarchical document symbols for functions and scripts", () => {
    const lorenzSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-lorenz-rhs", "lorenz_rhs.m"), "utf-8");
    const fnSyms = getMatlabDocumentSymbols(lorenzSrc, "lorenz_rhs.m");
    assert.strictEqual(fnSyms.length, 1);
    assert.strictEqual(fnSyms[0]!.name, "lorenz_rhs");
    assert.ok(fnSyms[0]!.children && fnSyms[0]!.children.some((c) => c.name === "sigma"));

    const pidSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-pid-step", "pid_step.m"), "utf-8");
    const scriptSyms = getMatlabDocumentSymbols(pidSrc, "pid_step.m");
    assert.ok(scriptSyms.some((s) => s.name === "kp"));
    assert.ok(scriptSyms.some((s) => s.name === "y"));
  });

  it("provides hover documentation and completions", () => {
    const lorenzSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-lorenz-rhs", "lorenz_rhs.m"), "utf-8");
    const kwHover = getMatlabHover(lorenzSrc, { line: 1, character: 2 });
    assert.ok(kwHover && kwHover.contents.value.includes("function"));

    const paramHover = getMatlabHover(lorenzSrc, { line: 2, character: 4 });
    assert.ok(paramHover && paramHover.contents.value.includes("sigma"));

    const odeHover = getMatlabHover("[t, y] = ode45('lorenz_rhs', [0 10], [1; 1; 1]);", { line: 0, character: 10 });
    assert.ok(odeHover && odeHover.contents.value.includes("ode45"));

    const completions = getMatlabCompletions(lorenzSrc, { line: 4, character: 0 });
    assert.ok(completions.some((c) => c.label === "ode45"));
    assert.ok(completions.some((c) => c.label === "function"));
    assert.ok(completions.some((c) => c.label === "sigma"));
  });
});
