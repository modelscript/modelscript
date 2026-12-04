// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import { Context as ModelicaContext } from "@modelscript/modelica";
import { FIELD_NAMES as modelicaFieldNames, SYNTAX_NAMES as modelicaSyntaxNames } from "@modelscript/modelica/parser";
import { initBltWasm } from "@modelscript/runtime";
import { simulateArenaAsync } from "@modelscript/simulate";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);

let modelicaParserReady = false;
async function ensureModelicaParser(): Promise<void> {
  if (modelicaParserReady) return;
  await initBltWasm();
  const wasmPath = require.resolve("@modelscript/modelica/parser.tables.bin");
  const { parser } = await createWasmParser(wasmPath, {
    syntaxNames: modelicaSyntaxNames,
    fieldNames: modelicaFieldNames,
  });
  ModelicaContext.registerParser(".mo", parser as never);
  modelicaParserReady = true;
}

const WIND_TURBINE_TEST_MODEL = `
model WindTurbineOverrideTest
  parameter Real J_rotor = 3.54e7;
  parameter Real rho = 1.225;
  parameter Real R_blade = 63.0;
  parameter Real Cp = 0.45;
  parameter Real v_wind = 11.4;
  parameter Real k_load = 2.0e6;
  constant Real pi = 3.141592653589793;

  Real omega_rotor(start = 1.24, fixed = true);
  Real tau_aero;
  Real P_aero;
equation
  P_aero = 0.5 * rho * pi * R_blade * R_blade * Cp * v_wind * v_wind * v_wind;
  tau_aero = P_aero / max(omega_rotor, 0.1);
  J_rotor * der(omega_rotor) = tau_aero - k_load * omega_rotor;
  annotation(experiment(StartTime = 0, StopTime = 30, Interval = 0.5));
end WindTurbineOverrideTest;
`;

function getFinalValue(res: Awaited<ReturnType<typeof simulateArenaAsync>>, varName: string): number {
  const idx = res.states.indexOf(varName);
  assert.ok(idx >= 0, `Expected output variable '${varName}' in [${res.states.join(", ")}]`);
  const lastRow = res.y[res.y.length - 1];
  assert.ok(lastRow, "Expected non-empty simulation trajectory");
  return lastRow[idx] ?? NaN;
}

test("parameterOverrides update equations composed solely of parameters when omcCompatibility is enabled", async () => {
  await ensureModelicaParser();

  const ctx = new ModelicaContext();
  const uri = "file:///workspace/WindTurbineOverrideTest.mo";
  ctx.load(WIND_TURBINE_TEST_MODEL, uri);

  const arena = ctx.flattenArena("WindTurbineOverrideTest", undefined, uri, {
    arrayMode: "scalarize",
    omcCompatibility: true,
  });
  assert.ok(arena, "Expected arena to flatten");

  const pAeroId = arena.interner.intern("P_aero");
  const omegaId = arena.interner.intern("omega_rotor");
  const outputStringIds = [omegaId, pAeroId];

  const baseRes = await simulateArenaAsync(arena, {
    startTime: 0,
    stopTime: 30,
    step: 0.5,
    solver: "dopri5",
    outputStringIds,
  });
  const omegaBase = getFinalValue(baseRes, "omega_rotor");
  const pAeroBase = getFinalValue(baseRes, "P_aero");
  const expectedBasePower = 0.5 * 1.225 * Math.PI * 63 * 63 * 0.45 * 11.4 ** 3;
  assert.ok(
    Math.abs(pAeroBase - expectedBasePower) / expectedBasePower < 1e-4,
    `Expected baseline P_aero ~ ${expectedBasePower}, got ${pAeroBase}`,
  );

  const resR70 = await simulateArenaAsync(arena, {
    startTime: 0,
    stopTime: 30,
    step: 0.5,
    solver: "dopri5",
    outputStringIds,
    parameterOverrides: new Map([["R_blade", 70.0]]),
  });
  const omega70 = getFinalValue(resR70, "omega_rotor");
  const pAero70 = getFinalValue(resR70, "P_aero");
  const expectedPower70 = 0.5 * 1.225 * Math.PI * 70 * 70 * 0.45 * 11.4 ** 3;
  assert.ok(
    Math.abs(pAero70 - expectedPower70) / expectedPower70 < 1e-4,
    `Expected R_blade=70 P_aero ~ ${expectedPower70}, got ${pAero70}`,
  );
  assert.ok(
    omega70 > omegaBase + 0.05,
    `Expected omega_rotor(R_blade=70)=${omega70} > omega_base+0.05 (${omegaBase + 0.05})`,
  );

  const resV25 = await simulateArenaAsync(arena, {
    startTime: 0,
    stopTime: 30,
    step: 0.5,
    solver: "dopri5",
    outputStringIds,
    parameterOverrides: new Map([["v_wind", 25.0]]),
  });
  const omega25 = getFinalValue(resV25, "omega_rotor");
  const pAero25 = getFinalValue(resV25, "P_aero");
  const expectedPower25 = 0.5 * 1.225 * Math.PI * 63 * 63 * 0.45 * 25.0 ** 3;
  assert.ok(
    Math.abs(pAero25 - expectedPower25) / expectedPower25 < 1e-4,
    `Expected v_wind=25 P_aero ~ ${expectedPower25}, got ${pAero25}`,
  );
  assert.ok(
    omega25 > omegaBase + 0.2,
    `Expected omega_rotor(v_wind=25)=${omega25} > omega_base+0.2 (${omegaBase + 0.2})`,
  );
});
