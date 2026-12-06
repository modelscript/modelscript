// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { simula67Indexing } from "../src/indexing.js";
import { getSimula67Completions, getSimula67DocumentSymbols, getSimula67Hover, validateSimula67 } from "../src/lsp.js";

const SAMPLE = `SIMULATION BEGIN
  CLASS Reactor;
  BEGIN
    REAL temp, coolant_flow, gain;
    temp := 300.0;
    coolant_flow := 2.5;
    gain := 0.15;
    HOLD(10.0);
  END;
  REF(Reactor) r1;
  r1 :- NEW Reactor;
  INSPECT r1 DO temp := 325.0;
END;`;

describe("@modelscript/simula67 — LSP & Indexing", () => {
  it("provides diagnostics, document symbols, hover, and completions", () => {
    const diags = validateSimula67(SAMPLE, "process.sim67");
    assert.equal(diags.length, 0);

    const symbols = getSimula67DocumentSymbols(SAMPLE, "process.sim67");
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]!.name, "process");
    assert.ok(symbols[0]!.children && symbols[0]!.children.length >= 2);

    const hoverHold = getSimula67Hover(SAMPLE, { line: 7, character: 5 });
    assert.ok(hoverHold && hoverHold.contents.value.includes("HOLD"));

    const hoverReactor = getSimula67Hover(SAMPLE, { line: 1, character: 9 });
    assert.ok(hoverReactor && hoverReactor.contents.value.includes("Reactor"));

    const comps = getSimula67Completions("HO", { line: 0, character: 2 });
    assert.ok(comps.some((c) => c.label === "HOLD"));
  });

  it("sniffs .sim files strictly for SIMULA 67 keywords to avoid GPSS/SIMSCRIPT/SIMPACK collisions", () => {
    assert.equal(simula67Indexing.canIndex("file:///demo.sim67", ""), true);
    assert.equal(simula67Indexing.canIndex("file:///demo.sim", SAMPLE), true);

    // GPSS .sim deck should NOT be claimed by simula67
    assert.equal(
      simula67Indexing.canIndex("file:///queue.sim", "GENERATE 10,3\nSEIZE SERVER\nADVANCE 5\nTERMINATE 1"),
      false,
    );

    // SIMSCRIPT .sim deck should NOT be claimed by simula67
    assert.equal(
      simula67Indexing.canIndex("file:///model.sim", "PREAMBLE\nTEMPORARY ENTITIES\nEVERY JOB HAS A DURATION\nEND"),
      false,
    );

    // SIMPACK .sim file should NOT be claimed by simula67
    assert.equal(simula67Indexing.canIndex("file:///bogie.sim", "HEADER\nBODY carbody\nJOINT revolute\nEND"), false);
  });
});
