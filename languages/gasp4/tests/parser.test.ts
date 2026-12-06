// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseGasp4 } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/gasp4 — Cleanroom Deck Parser", () => {
  it("parses 01-soaking-pit/soaking_pit.gasp accurately", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8");
    const prog = parseGasp4(src, "soaking_pit.gasp");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.hasFin, true);
    assert.equal(prog.title, "GASP IV COMBINED CONTINUOUS/DISCRETE MODEL");
    assert.equal(prog.subroutines.length, 2);

    const stateSub = prog.subroutines[0]!;
    assert.equal(stateSub.name, "STATE");
    assert.equal(stateSub.kind, "STATE");
    assert.equal(stateSub.hasReturn, true);
    assert.equal(stateSub.hasEnd, true);

    const scondSub = prog.subroutines[1]!;
    assert.equal(scondSub.name, "SCOND");
    assert.equal(scondSub.kind, "SCOND");
    assert.ok(scondSub.statements.some((s) => s.kind === "if"));

    assert.equal(prog.parameters.get("TA")?.value, 1800.0);
    assert.equal(prog.parameters.get("KHEAT")?.value, 0.08);
    assert.equal(prog.assignments.length, 2);
    assert.equal(prog.assignments[0]!.targetKind, "SS");
    assert.equal(prog.assignments[0]!.stateIndex, 1);
    assert.equal(prog.assignments[1]!.targetKind, "DD");
    assert.equal(prog.assignments[1]!.stateIndex, 1);
  });

  it("parses 02-tanker-fleet/tanker.g4 with TIMST directive", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-tanker-fleet", "tanker.g4"), "utf8");
    const prog = parseGasp4(src, "tanker.g4");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.hasFin, true);
    assert.equal(prog.parameters.get("QIN")?.value, 120.0);
    assert.equal(prog.parameters.get("QOUT")?.value, 95.0);
    assert.ok(prog.directives.some((d) => d.kind === "TIMST"));
    assert.ok(prog.directives.some((d) => d.kind === "FIN"));
  });

  it("records parseDiagnostics on malformed statements", () => {
    const prog = parseGasp4("SUBROUTINE STATE\nPARAM BAD_ENTRY\nEND\nFIN\n");
    assert.ok(prog.parseDiagnostics.length > 0);
  });
});
