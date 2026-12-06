// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Simula67ErrorCode } from "../src/errors.js";
import { lintSimula67 } from "../src/lints/index.js";

describe("@modelscript/simula67 — Semantic & Discrete-Event Lints", () => {
  it("produces zero diagnostics on a clean, well-typed SIMULA 67 simulation model", () => {
    const clean = `SIMULATION BEGIN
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

    const diags = lintSimula67(clean);
    assert.equal(diags.length, 0);
  });

  it("detects duplicate symbols (SIM672001) and undefined REF class (SIM672003)", () => {
    const bad = `SIMULATION BEGIN
      REAL x, x;
      REF(MissingClass) ptr;
      x := 1.0;
      ptr :- NEW MissingClass;
    END;`;

    const diags = lintSimula67(bad);
    assert.ok(diags.some((d) => d.code === Simula67ErrorCode.DUPLICATE_SYMBOL.id));
    assert.ok(diags.some((d) => d.code === Simula67ErrorCode.UNDEFINED_REF_CLASS.id));
  });

  it("detects discrete-event operations outside SIMULATION (SIM673001) and non-positive HOLD (SIM673002)", () => {
    const outside = `BEGIN
      HOLD(0.0);
    END;`;

    const diags = lintSimula67(outside);
    assert.ok(diags.some((d) => d.code === Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.id));
    assert.ok(diags.some((d) => d.code === Simula67ErrorCode.INVALID_HOLD_DURATION.id));
  });

  it("detects invalid INSPECT targets (SIM673003) and invalid :- assignments (SIM673004)", () => {
    const badOps = `SIMULATION BEGIN
      REAL scalar;
      scalar :- NEW Unknown;
      INSPECT scalar DO scalar := 2.0;
    END;`;

    const diags = lintSimula67(badOps);
    assert.ok(diags.some((d) => d.code === Simula67ErrorCode.INVALID_REF_ASSIGNMENT.id));
    assert.ok(diags.some((d) => d.code === Simula67ErrorCode.INVALID_INSPECT_TARGET.id));
  });

  it("warns on unused variable declarations (SIM674001)", () => {
    const unused = `SIMULATION BEGIN
      INTEGER unused_counter;
      HOLD(1.0);
    END;`;

    const diags = lintSimula67(unused);
    assert.ok(diags.some((d) => d.code === Simula67ErrorCode.UNUSED_DECLARATION.id && d.severity === "warning"));
  });
});
