// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerSimula67ToDae } from "../src/dae/index.js";

describe("@modelscript/simula67 — DAEBuilder Arena Lowering", () => {
  it("lowers parameters, algebraic equations, and HOLD/clock dynamics into an explicit DAEBuilder", () => {
    const src = `SIMULATION BEGIN
      COMMENT M/M/1 Discrete-Event Queue in SIMULA 67;
      REAL arrival_rate, service_rate, util;
      INTEGER queue_len;
      arrival_rate := 0.8;
      service_rate := 1.0;
      util := arrival_rate / service_rate;
      PROCESS CLASS Customer;
      BEGIN
        HOLD(1.25);
      END;
      ACTIVATE NEW Customer AT 0.0;
      HOLD(100.0);
    END;`;

    const builder = new DAEBuilder(undefined, "MM1_QUEUE");
    const result = lowerSimula67ToDae(src, builder);

    assert.equal(result.dae, builder);
    assert.ok(builder.getVarCount() > 0, "Expected DAE variables to be registered");
    assert.ok(result.parameterIndices.length >= 2, "Expected parameters for arrival_rate, service_rate, hold_dt");
    assert.ok(result.stateVarIndices.length >= 3, "Expected continuous state vars for sim_time and HOLD phases");
    assert.ok(result.equationCount >= 4, "Expected algebraic and differential rate equations");
    assert.ok(result.variableMap.has("arrival_rate"));
    assert.ok(result.variableMap.has("util"));
    assert.ok(result.variableMap.has("sim_time"));
  });

  it("creates a default DAEBuilder when none is supplied and lowers INSPECT updates", () => {
    const src = `SIMULATION BEGIN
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

    const result = lowerSimula67ToDae(src);
    assert.ok(result.dae.getVarCount() >= 6);
    assert.ok(result.equationCount >= 3);
    assert.ok(result.variableMap.has("Reactor.temp"));
    assert.ok(result.variableMap.has("Reactor.coolant_flow"));
  });
});
