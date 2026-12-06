// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseBondgraph } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/bondgraph — Parser", () => {
  it("parses the 01-rlc-oscillator example cleanly", () => {
    const text = fs.readFileSync(path.join(EXAMPLES_DIR, "01-rlc-oscillator", "rlc.bg"), "utf8");
    const prog = parseBondgraph(text, "rlc.bg");

    assert.equal(prog.systemName, "SeriesRLC");
    assert.equal(prog.hasEnd, true);
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.nodes.size, 5);
    assert.equal(prog.bonds.length, 4);

    assert.equal(prog.nodes.get("Vin")?.kind, "SE");
    assert.equal(prog.nodes.get("Vin")?.value, 10.0);
    assert.equal(prog.nodes.get("L1")?.kind, "I");
    assert.equal(prog.nodes.get("C1")?.kind, "C");
    assert.equal(prog.nodes.get("J1")?.kind, "1");
    assert.deepEqual(
      prog.bonds.map((b) => `${b.from}->${b.to}`),
      ["Vin->J1", "J1->R1", "J1->L1", "J1->C1"],
    );
  });

  it("parses the 02-dc-transducer example cleanly", () => {
    const text = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dc-transducer", "transducer.enp"), "utf8");
    const prog = parseBondgraph(text, "transducer.enp");

    assert.equal(prog.systemName, "MotorDrive");
    assert.equal(prog.hasEnd, true);
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.nodes.size, 8);
    assert.equal(prog.bonds.length, 7);
    assert.equal(prog.nodes.get("Km")?.kind, "GY");
    assert.equal(prog.nodes.get("Km")?.value, 0.65);
    assert.equal(prog.nodes.get("Elec")?.kind, "1");
    assert.equal(prog.nodes.get("Mech")?.kind, "1");
  });

  it("supports NODE/ELEMENT, PARAM, INCON, star comments, and direct power bonds", () => {
    const src = `* ENPORT style deck
SYSTEM MassSpring
PARAM KVAL = 100.0, MVAL = 2.0
INCON C1_q = 0.25
NODE Fsrc SF = 1.5
ELEMENT M1 I = MVAL
ELEMENT C1 C = KVAL
1 -> Fsrc
1 -> M1
1 -> C1
END
`;
    const prog = parseBondgraph(src, "spring.enport");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.systemName, "MassSpring");
    assert.equal(prog.parameters.get("KVAL")?.value, 100.0);
    assert.equal(prog.parameters.get("MVAL")?.value, 2.0);
    assert.equal(prog.initialConditions.get("C1_q")?.value, 0.25);
    assert.equal(prog.nodes.get("Fsrc")?.kind, "SF");
    assert.equal(prog.nodes.get("M1")?.valueExpr, "MVAL");
    assert.equal(prog.nodes.get("1")?.kind, "1");
    assert.equal(prog.bonds.length, 3);
  });

  it("emits parseDiagnostics for malformed statements", () => {
    const prog = parseBondgraph("SYSTEM Bad\nUNKNOWN_DIRECTIVE xyz\nR R1 =\nEND\n");
    assert.equal(prog.parseDiagnostics.length, 2);
    assert.equal(prog.parseDiagnostics[0]?.code, "BG1001");
    assert.equal(prog.parseDiagnostics[1]?.code, "BG1001");
  });
});
