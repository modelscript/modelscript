// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintBondgraph } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/bondgraph — Linter", () => {
  it("produces zero diagnostics on both valid example models", () => {
    const rlcText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-rlc-oscillator", "rlc.bg"), "utf8");
    const motorText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dc-transducer", "transducer.enp"), "utf8");

    assert.equal(lintBondgraph(rlcText).length, 0);
    assert.equal(lintBondgraph(motorText).length, 0);
  });

  it("detects duplicate nodes, undefined endpoints, and parameter errors", () => {
    const bad = `SYSTEM Broken
SE Vin = 10.0
SE Vin = 5.0
I L1 = -0.1
R R1 = -2.0
GY G1 = 0.0
JUNCTION 1 J1
BOND Vin -> MissingNode
BOND J1 -> L1
BOND J1 -> R1
BOND J1 -> G1
END
`;
    const diags = lintBondgraph(bad);
    const ids = new Set(diags.map((d) => d.id));
    assert.ok(ids.has("BG2001"), "Expected duplicate node BG2001");
    assert.ok(ids.has("BG2002"), "Expected undefined node BG2002");
    assert.ok(ids.has("BG3001"), "Expected 2-port GY topology BG3001");
    assert.ok(ids.has("BG3002"), "Expected invalid parameter value BG3002");
  });

  it("detects self-loops, over-connected 1-ports, disconnected nodes, and missing END", () => {
    const bad = `SYSTEM TopologyErr
SE V1 = 12.0
R R1 = 4.0
C C1 = 0.1
JUNCTION 1 J1
BOND V1 -> J1
BOND J1 -> R1
BOND R1 -> J1
BOND J1 -> J1
`;
    const diags = lintBondgraph(bad);
    const ids = new Set(diags.map((d) => d.id));
    assert.ok(ids.has("BG3001"), "Expected topology error BG3001 for self-loop / over-connected 1-port");
    assert.ok(ids.has("BG4001"), "Expected missing END warning BG4001");
    assert.ok(ids.has("BG4002"), "Expected disconnected node warning BG4002 for C1");
  });
});
