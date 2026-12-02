// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { compileUserComponentStep, compileUserComponentWasmStep } from "../src/index.js";

describe("@modelscript/easy5 User Code WASM VM Step Suite", () => {
  test("compileUserComponentWasmStep executes with WASM backend and matches TS step within 1e-10 across multiple steps", () => {
    const code = `
#STORAGE REAL:1 INTEGER:1
#LOCAL REAL tau, gain, y
tau = 0.02
gain = 2.5
IF (FIRSTSTEP) THEN
  STORF(1) = 0.0
  STORI(1) = 0
ENDIF
STORI(1) = STORI(1) + 1
y = STORF(1) + DELT * (gain * $U - STORF(1)) / tau
STORF(1) = y
$Y = y
`;

    const tsComp = compileUserComponentStep(code);
    const wasmComp = compileUserComponentWasmStep(code);

    try {
      assert.equal(wasmComp.backendUsed, "wasm");

      const dt = 0.001;
      const numSteps = 50;
      const tsStorf = new Float64Array(tsComp.numRealStates);
      const tsStori = new Int32Array(tsComp.numIntStates);
      const wasmStorf = new Float64Array(wasmComp.numRealStates);
      const wasmStori = new Int32Array(wasmComp.numIntStates);
      const tsLocals: Record<string, number | boolean | string> = {};
      const wasmLocals: Record<string, number | boolean | string> = {};
      const tsOutputs: Record<string, number> = {};
      const wasmOutputs: Record<string, number> = {};

      for (let i = 0; i < numSteps; i++) {
        const time = i * dt;
        const uVal = 1.0 + 0.5 * Math.sin(2.0 * Math.PI * 10.0 * time);
        const firstStep = i === 0;
        const lastStep = i === numSteps - 1;

        tsComp.step({
          time,
          dt,
          firstStep,
          lastStep,
          inputs: { U: uVal },
          outputs: tsOutputs,
          locals: tsLocals,
          storf: tsStorf,
          stori: tsStori,
        });

        wasmComp.step({
          time,
          dt,
          firstStep,
          lastStep,
          inputs: { U: uVal },
          outputs: wasmOutputs,
          locals: wasmLocals,
          storf: wasmStorf,
          stori: wasmStori,
        });

        assert.ok(
          Math.abs((wasmOutputs["Y"] ?? 0) - (tsOutputs["Y"] ?? 0)) < 1e-10,
          `Step ${i} output Y mismatch: wasm=${wasmOutputs["Y"]} vs ts=${tsOutputs["Y"]}`,
        );
        assert.ok(
          Math.abs((wasmStorf[0] ?? 0) - (tsStorf[0] ?? 0)) < 1e-10,
          `Step ${i} STORF(1) mismatch: wasm=${wasmStorf[0]} vs ts=${tsStorf[0]}`,
        );
        assert.equal(wasmStori[0], tsStori[0], `Step ${i} STORI(1) mismatch`);
        assert.ok(
          Math.abs(Number(wasmLocals["y"] ?? 0) - Number(tsLocals["y"] ?? 0)) < 1e-10,
          `Step ${i} local y mismatch`,
        );
      }
    } finally {
      wasmComp.dispose();
    }
  });

  test("compileUserComponentWasmStep handles subroutine inputs/outputs and EMTDC primitives", () => {
    const code = `
#STORAGE REAL:2 INTEGER:0
#LOCAL REAL filtered
CALL REALPOLE(1.5, 0.01, $Vin, filtered)
$Vout = filtered + 0.25 * SIN($Vin)
`;

    const tsComp = compileUserComponentStep(code);
    const wasmComp = compileUserComponentWasmStep(code);

    try {
      assert.equal(wasmComp.backendUsed, "wasm");

      const dt = 0.0005;
      const tsStorf = new Float64Array(tsComp.numRealStates);
      const wasmStorf = new Float64Array(wasmComp.numRealStates);
      let tsOut = 0;
      let wasmOut = 0;

      for (let i = 0; i < 40; i++) {
        const time = i * dt;
        const vin = 2.0 * Math.cos(20.0 * time);
        const firstStep = i === 0;

        tsComp.step({
          time,
          dt,
          firstStep,
          getInput: (name) => (name === "Vin" ? vin : 0),
          setOutput: (name, val) => {
            if (name === "Vout") tsOut = val;
          },
          storf: tsStorf,
        });

        wasmComp.step({
          time,
          dt,
          firstStep,
          getInput: (name) => (name === "Vin" ? vin : 0),
          setOutput: (name, val) => {
            if (name === "Vout") wasmOut = val;
          },
          storf: wasmStorf,
        });

        assert.ok(Math.abs(wasmOut - tsOut) < 1e-10, `Step ${i} Vout mismatch: wasm=${wasmOut} vs ts=${tsOut}`);
      }
    } finally {
      wasmComp.dispose();
    }
  });

  test("compileUserComponentWasmStep falls back cleanly to TS when bytecode compilation is unsupported", () => {
    const code = `
STORC(1) = "EASY5"
$Out = $In * 3.0
`;

    const wasmComp = compileUserComponentWasmStep(code);
    try {
      assert.equal(wasmComp.backendUsed, "ts");
      const outputs: Record<string, number> = {};
      wasmComp.step({
        time: 0,
        dt: 0.01,
        firstStep: true,
        inputs: { In: 4.0 },
        outputs,
      });
      assert.equal(outputs["Out"], 12.0);
    } finally {
      wasmComp.dispose();
    }
  });

  test("compileUserComponentWasmStep syncs subroutine formal inputs and outputs across steps", () => {
    const code = `
subroutine gain_offset(u_in, y_out)
  implicit none
  real(8), intent(in) :: u_in
  real(8), intent(out) :: y_out
  y_out = 3.0 * u_in - 1.5
end subroutine gain_offset
`;

    const tsComp = compileUserComponentStep(code);
    const wasmComp = compileUserComponentWasmStep(code);

    try {
      assert.equal(wasmComp.backendUsed, "wasm");

      const tsLocals: Record<string, number | boolean | string> = {};
      const wasmLocals: Record<string, number | boolean | string> = {};
      const wasmOutputs: Record<string, number> = {};

      for (let i = 0; i < 10; i++) {
        const u = i * 0.5 - 1.0;
        tsLocals["u_in"] = u;
        tsComp.step({
          time: i * 0.01,
          dt: 0.01,
          firstStep: i === 0,
          locals: tsLocals,
        });

        wasmComp.step({
          time: i * 0.01,
          dt: 0.01,
          firstStep: i === 0,
          inputs: { u_in: u },
          outputs: wasmOutputs,
          locals: wasmLocals,
        });

        const tsY = Number(tsLocals["y_out"] ?? 0);
        const wasmY = wasmOutputs["y_out"] ?? 0;
        assert.ok(Math.abs(wasmY - tsY) < 1e-10, `Step ${i} y_out mismatch: wasm=${wasmY} vs ts=${tsY}`);
        assert.ok(Math.abs(Number(wasmLocals["y_out"] ?? 0) - tsY) < 1e-10);
      }
    } finally {
      wasmComp.dispose();
    }
  });
});
