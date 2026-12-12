// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectLinearSyntaxErrors, getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/epanet/wasm-parser";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arenaToEpanetNetwork,
  epanetToModelica,
  evaluateSysmlVariants,
  lowerEpanetToDae,
  parseInpToArena,
  verifyPressureBoundsInterval,
  verifySysmlRequirements,
} from "../src/index.js";

describe("EPANET Phase 0-3: GLR Syntax, Dynamic DAE, Formal Bounds, SysML v2 & Modelica.Fluid", () => {
  it("parses [TITLE] with '-' and [TANKS] with '*' with 0 WASM GLR syntax errors", () => {
    const inp = `[TITLE]
SYNTHETIC DEMO - NOT ACTUAL UTILITY GIS

[RESERVOIRS]
R1 100.0

[TANKS]
T1 50.0 5.0 1.0 10.0 15.0 0.0 * YES

[JUNCTIONS]
J1 20.0 10.0

[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 T1 300 200 130 0 OPEN
`;
    const parser = getOrLoadLanguageWasmParser("epanet", import.meta.url, createWasmParserSync);
    const tree = parser.parse(inp);
    const errors = collectLinearSyntaxErrors(tree, 10);
    assert.strictEqual(errors.length, 0);
  });

  it("lowers pumps and valves into DAEBuilder and emits OpenTank/ControlledPump/ValveLinear in Modelica.Fluid", () => {
    const inp = `[RESERVOIRS]
R1 50.0
[TANKS]
T1 80.0 5.0 1.0 10.0 12.0 0.0
[JUNCTIONS]
J1 20.0 10.0
J2 20.0 10.0
[PIPES]
P1 J1 J2 300 250 130 0 OPEN
P2 J2 T1 300 200 130 0 OPEN
[PUMPS]
PU1 R1 J1 POWER 35.0
[VALVES]
V1 J1 J2 200 PRV 45.0 0
`;
    const net = arenaToEpanetNetwork(parseInpToArena(inp));
    const dae = lowerEpanetToDae(net);
    assert(dae.getVarCount() >= 8);
    assert(dae.getEqCount() >= 8);

    const mo = epanetToModelica(net);
    assert(mo.includes("OpenTank tank_T1"));
    assert(mo.includes("ControlledPump pump_PU1"));
    assert(mo.includes("ValveLinear valve_V1"));
  });

  it("certifies formal interval pressure bounds and evaluates SysML v2 requirements & variants", () => {
    const inp = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 10.0
J2 25.0 12.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 J2 400 200 130 0 OPEN
`;
    const arena = parseInpToArena(inp);
    const net = arenaToEpanetNetwork(arena);

    const bounds = verifyPressureBoundsInterval(net, {
      demandUncertaintyFraction: 0.2,
      minAllowablePressureM: 20.0,
      maxAllowablePressureM: 90.0,
    });
    assert.strictEqual(bounds.allCertified, true);
    assert(bounds.minCertifiedPressureM > 20.0);

    const verdicts = verifySysmlRequirements(net, [
      { id: "REQ_MIN_P", name: "Minimum Residual Pressure >= 20m", minPressureM: 20.0 },
      { id: "REQ_MAX_V", name: "Max Velocity <= 3.0 m/s", maxVelocityMps: 3.0 },
      { id: "REQ_FIRE", name: "Fire Flow >= 30 L/s", minFireFlowLps: 30.0 },
    ]);
    assert.strictEqual(
      verdicts.every((v) => v.satisfied),
      true,
    );

    const trade = evaluateSysmlVariants(arena, [
      { variantId: "baseline", demandMultiplier: 1.0 },
      { variantId: "peak_growth_2035", demandMultiplier: 1.5, pddRequiredPressureM: 20.0 },
    ]);
    assert.strictEqual(trade.length, 2);
    assert(trade[1]!.minPressureM <= trade[0]!.minPressureM);
  });
});
