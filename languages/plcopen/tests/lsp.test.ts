// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { executePlcopenAction, getPlcopenDocumentSymbols, getPlcopenHover, validatePlcopen } from "../src/lsp.js";

describe("PLCopen LSP Services", () => {
  const sampleSt = `
    PROGRAM Feeder
      VAR_INPUT
        PartSensor : BOOL;
      END_VAR
      VAR_OUTPUT
        Pusher : BOOL;
      END_VAR
      Pusher := PartSensor;
    END_PROGRAM
  `;

  it("validates code and produces diagnostics", () => {
    const diags = validatePlcopen(sampleSt);
    assert.strictEqual(diags.length, 0);

    const badCode = `
      PROGRAM BadFeeder
        VAR LocalX : INT; END_VAR
        RETURN;
        LocalX := 10;
      END_PROGRAM
    `;
    const badDiags = validatePlcopen(badCode);
    assert(badDiags.length > 0);
    assert(badDiags.some((d) => d.code === "M7709"));
  });

  it("extracts LSP document symbols", () => {
    const symbols = getPlcopenDocumentSymbols(sampleSt);
    assert.strictEqual(symbols.length, 1);
    assert.strictEqual(symbols[0]!.name, "Feeder");
    assert(symbols[0]!.children !== undefined);
    assert.strictEqual(symbols[0]!.children.length, 2);
  });

  it("provides hover details on POU and variables", () => {
    const hover = getPlcopenHover(sampleSt, 10);
    assert(hover !== null);
    assert(hover.contents.value.includes("Feeder"));
  });

  it("executes custom domain actions via executePlcopenAction", async () => {
    const daeRes = await executePlcopenAction("plcopen_to_dae", sampleSt);
    assert(daeRes.variableCount >= 2);

    const moRes = await executePlcopenAction("plcopen_to_modelica", sampleSt);
    assert(typeof moRes === "string");
    assert(moRes.includes("block Feeder"));

    const scanRes = await executePlcopenAction("plcopen_run_scan", sampleSt, {
      cycles: 3,
      dtMs: 10,
    });
    assert.strictEqual(scanRes.cycles, 3);
  });

  it("surfaces formal KnownBits, interlock, CEGAR, and contract diagnostics cleanly via validatePlcopen", () => {
    const safeSt = `
      (*@ requires x >= 0 AND x <= 100; ensures y >= 1; *)
      PROGRAM SafeLspCell
        VAR_INPUT
          raw : BYTE;
          x : INT;
          Interlock : BOOL;
          ESTOP : BOOL;
        END_VAR
        VAR_OUTPUT
          y : INT;
          MOTOR_CMD : BOOL := FALSE;
        END_VAR
        VAR
          arr : ARRAY[0..7] OF INT;
          idx : INT := 0;
          val : INT := 0;
        END_VAR
        idx := raw AND 7;
        val := arr[idx];
        y := x + 1;
        IF Interlock AND NOT ESTOP THEN
          MOTOR_CMD := TRUE;
        ELSE
          MOTOR_CMD := FALSE;
        END_IF;
      END_PROGRAM
    `;
    const safeDiags = validatePlcopen(safeSt);
    assert.strictEqual(safeDiags.length, 0, `Expected 0 LSP diagnostics, got: ${JSON.stringify(safeDiags)}`);

    const unsafeSt = `
      (*@ requires x >= 0 AND x <= 50; ensures y >= 100; *)
      PROGRAM UnsafeLspCell
        VAR_INPUT
          raw : BYTE;
          x : INT;
          ESTOP : BOOL;
        END_VAR
        VAR_OUTPUT
          y : INT;
          MOTOR_CMD : BOOL := FALSE;
        END_VAR
        VAR
          arr : ARRAY[0..7] OF INT;
          idx : INT := 0;
          val : INT := 0;
        END_VAR
        idx := raw AND 15;
        val := arr[idx];
        MOTOR_CMD := TRUE;
        y := x + 1;
      END_PROGRAM
    `;
    const unsafeDiags = validatePlcopen(unsafeSt);
    assert.ok(unsafeDiags.some((d) => d.code === "PLC_ARRAY_OOB" && d.source === "plcopen-verifier"));
    assert.ok(unsafeDiags.some((d) => d.code === "PLC_INTERLOCK_VIOLATION" && d.source === "plcopen-verifier"));
    assert.ok(unsafeDiags.some((d) => d.code === "PLC_CONTRACT_VIOLATION" && d.source === "plcopen-verifier"));
  });
});
