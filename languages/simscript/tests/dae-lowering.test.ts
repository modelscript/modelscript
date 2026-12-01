// SPDX-License-Identifier: AGPL-3.0-or-later

import { Causality, DAEBuilder, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerSimscriptToDae, resolveSimscriptSchemaParamDefaults, simscriptToDae } from "../src/dae/index.js";
import { parseSimscript } from "../src/parser/index.js";

function countDaeUnknowns(dae: DAEBuilder): number {
  return dae
    .variables()
    .filter(
      (v) =>
        (v.variability === Variability.Continuous || v.variability === Variability.Discrete) &&
        v.causality !== Causality.Input,
    ).length;
}

const JOB_SHOP_MODEL = `
'' MODEL: JobShopMMC
PREAMBLE
  PROCESSES
    INCLUDE ARRIVAL
    INCLUDE JOB
  RESOURCES
    EVERY MACHINE
  TALLY MEAN.FLOWTIME AS THE MEAN OF FLOW.TIME
  ACCUMULATE AVG.UTIL AS THE MEAN OF N.X.MACHINE
  ACCUMULATE AVG.QUEUE AS THE MEAN OF N.Q.MACHINE
END

MAIN
  LET U.MACHINE = 3
  ACTIVATE A ARRIVAL NOW
  START SIMULATION
END

PROCESS ARRIVAL
  ACTIVATE A JOB NOW
  ACTIVATE A ARRIVAL IN EXPONENTIAL.F(1.25, 1)
END

PROCESS JOB
  REQUEST 1 MACHINE
  WORK EXPONENTIAL.F(2.5, 2)
  RELINQUISH 1 MACHINE
END
`;

describe("SIMSCRIPT II.5 Direct DAE Arena Lowering", () => {
  it("lowers SIMSCRIPT resources and TALLY/ACCUMULATE invariants directly into DAEBuilder", () => {
    const model = parseSimscript(JOB_SHOP_MODEL);
    const builder = new DAEBuilder(undefined, "JobShopMMC");
    const result = lowerSimscriptToDae(builder, model);

    assert.ok(result.stateVarIndices.length >= 1, "Expected at least one queue state variable");
    assert.ok(result.equationCount >= 8, `Expected >= 8 equations (5 resource + 3 stats), got ${result.equationCount}`);
    assert.strictEqual(
      countDaeUnknowns(builder),
      builder.eqCount,
      `Expected square DAE (unknowns === eqCount), got ${countDaeUnknowns(builder)} unknowns vs ${builder.eqCount} equations`,
    );
    assert.strictEqual(result.equationCount, builder.eqCount);
    assert.ok(result.variableMap.has("U_MACHINE"));
    assert.ok(result.variableMap.has("LAMBDA_MACHINE"));
    assert.ok(result.variableMap.has("MU_MACHINE"));
    assert.ok(result.variableMap.has("RHO_MACHINE"));
    assert.ok(result.variableMap.has("BUSY_MACHINE"));
    assert.ok(result.variableMap.has("L_MACHINE"));
    assert.ok(result.variableMap.has("W_MACHINE"));
    assert.ok(result.variableMap.has("Q_MACHINE"));
    assert.ok(result.variableMap.has("ACCUMULATE_AVG_UTIL"));
    assert.ok(result.variableMap.has("ACCUMULATE_AVG_QUEUE"));
    assert.ok(result.variableMap.has("TALLY_MEAN_FLOWTIME"));
  });

  it("constructs a standalone DAEBuilder via simscriptToDae and resolves stdlib schema defaults", () => {
    const model = parseSimscript(JOB_SHOP_MODEL);
    const dae = simscriptToDae(model);
    assert.ok(dae.lookupVariable("rho_MACHINE") !== -1);
    assert.ok(dae.lookupVariable("L_MACHINE") !== -1);
    assert.strictEqual(countDaeUnknowns(dae), dae.eqCount, "Expected square DAE from simscriptToDae");

    const defaults = resolveSimscriptSchemaParamDefaults("EXPONENTIAL.F", { MEAN: 4.0 });
    assert.strictEqual(defaults["MEAN"], 4.0);
    assert.strictEqual(defaults["STREAM"], 1);
  });

  it("produces a square DAE (unknowns === eqCount) for Port/Harbor M/M/3 with Parameter exogenous rates", () => {
    const portHarbor = `
'' MODEL: PortHarborBerthAllocation
PREAMBLE
  TEMPORARY ENTITIES
    EVERY SHIP BELONGS TO HARBOR.QUEUE
  PROCESSES
    INCLUDE ARRIVAL.GEN
    INCLUDE SHIP
  RESOURCES
    EVERY BERTH
  DEFINE HARBOR.QUEUE AS A FIFO SET
  ACCUMULATE AVG.BUSY.BERTHS AS THE MEAN OF N.X.BERTH
  ACCUMULATE AVG.HARBOR.QUEUE AS THE MEAN OF N.Q.BERTH
END

MAIN
  CREATE EVERY BERTH(1)
  LET U.BERTH = 3
  ACTIVATE A ARRIVAL.GEN NOW
  START SIMULATION
END

PROCESS ARRIVAL.GEN
  ACTIVATE A SHIP NOW
  ACTIVATE A ARRIVAL.GEN IN EXPONENTIAL.F(2.0, 1) HOURS
END

PROCESS SHIP
  FILE THIS SHIP IN HARBOR.QUEUE
  REQUEST 1 BERTH
  REMOVE FIRST SHIP FROM HARBOR.QUEUE
  WORK EXPONENTIAL.F(4.0, 2) HOURS
  RELINQUISH 1 BERTH
END
`;
    const model = parseSimscript(portHarbor);
    const dae = simscriptToDae(model);
    const unknowns = countDaeUnknowns(dae);
    assert.strictEqual(unknowns, 7);
    assert.strictEqual(dae.eqCount, 7);
    assert.strictEqual(unknowns, dae.eqCount);
    assert.strictEqual(dae.varCount, 10);
  });
});
