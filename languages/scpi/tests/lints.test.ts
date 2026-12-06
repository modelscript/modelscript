// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintScpi } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/scpi — Semantic Lints", () => {
  it("produces zero diagnostics for valid example sequences", () => {
    const sweep = fs.readFileSync(path.join(EXAMPLES_DIR, "01-dmm-sweep", "sweep.scpi"), "utf8");
    const scope = fs.readFileSync(path.join(EXAMPLES_DIR, "02-scope-capture", "scope.gpib"), "utf8");

    assert.deepEqual(lintScpi(sweep), []);
    assert.deepEqual(lintScpi(scope), []);
  });

  it("flags unknown IEEE-488.2 common commands (SCPI2001) and invalid queries (SCPI3003)", () => {
    const diags = lintScpi("*FOO\n*RST?\n*IDN? 42\n");
    const ids = diags.map((d) => d.id);
    assert.ok(ids.includes("SCPI2001"));
    assert.ok(ids.includes("SCPI3003"));
  });

  it("flags missing arguments (SCPI3002) and out-of-range positive setpoints (SCPI3001)", () => {
    const diags = lintScpi("*RST\n:SOURce:VOLTage\n:SOURce:CURRent:LIMit -0.5\n:TIMebase:SCALe 0\n");
    const ids = diags.map((d) => d.id);
    assert.ok(ids.includes("SCPI3002"));
    assert.ok(ids.includes("SCPI3001"));
  });

  it("emits warnings for missing initialization (SCPI4001) and redundant setpoints (SCPI4002)", () => {
    const diags = lintScpi(":SOURce:VOLTage 1.0\n:SOURce:VOLTage 2.0\n");
    const ids = diags.map((d) => d.id);
    assert.ok(ids.includes("SCPI4001"));
    assert.ok(ids.includes("SCPI4002"));
  });

  it("emits syntax/string diagnostics (SCPI1002)", () => {
    const diags = lintScpi('*IDN?\n:DISPlay:TEXT "hello\n');
    assert.ok(diags.some((d) => d.id === "SCPI1002"));
  });
});
