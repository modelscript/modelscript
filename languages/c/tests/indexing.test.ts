// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexCDocument } from "../src/indexing.js";
import { cLanguage } from "../src/language.js";

const SAMPLE_BMS_C = `#include <stdint.h>

extern void Rte_Write_CellTempPort_BMS_CellTemp(uint8_t value);
extern void Rte_Write_PackVoltagePort_BMS_PackVoltage(uint16_t value);
extern void Rte_Read_SensorPort_SensorVal(int16_t* outVal);

void Bms_UpdateTelemetry(int16_t rawTemp) {
  uint8_t BMS_CellTemp = (uint8_t)rawTemp;
  uint16_t BMS_PackVoltage = 4000;
  float ratio = 0.5f;
  int8_t signedHintVar = -5; // @dbc: BMS_CellTemp
  Rte_Write_CellTempPort_BMS_CellTemp(BMS_CellTemp);
  Rte_Write_PackVoltagePort_BMS_PackVoltage(BMS_PackVoltage);
  Rte_Read_SensorPort_SensorVal(&rawTemp);
}
`;

describe("C Workspace Indexing (@modelscript/c)", () => {
  it("detects C files and indexes functions, typed parameters, typed variables, @dbc hints, and RTE calls", () => {
    assert.equal(canIndexCDocument("bms_app.c"), true);
    assert.equal(canIndexCDocument("bms_app.h"), true);
    assert.equal(canIndexCDocument("notes.txt", "hello"), false);

    const ws = new UnifiedWorkspace(cLanguage);
    ws.setDocument("bms_app.c", SAMPLE_BMS_C);

    const fn = ws.findSymbolsByName("Bms_UpdateTelemetry")[0]!;
    assert.ok(fn);
    assert.equal(fn.kind, "Function");
    assert.equal(fn.ruleName, "FunctionDefinition");
    assert.ok(fn.startOffset > 0);
    assert.ok(fn.endOffset >= fn.startOffset);

    const param = ws.findSymbolsByName("rawTemp")[0]!;
    assert.ok(param);
    assert.equal(param.kind, "Variable");
    assert.equal(param.ruleName, "VariableDeclarator");
    const paramMeta = param.metadata as Record<string, unknown>;
    assert.equal(paramMeta["typeName"], "int16_t");
    assert.equal(paramMeta["typeMin"], -32768);
    assert.equal(paramMeta["typeMax"], 32767);
    assert.equal(paramMeta["isSigned"], true);
    assert.equal(paramMeta["isFloat"], false);

    const cellTemp = ws.findSymbolsByName("BMS_CellTemp")[0]!;
    const cellMeta = cellTemp.metadata as Record<string, unknown>;
    assert.equal(cellMeta["typeName"], "uint8_t");
    assert.equal(cellMeta["typeMin"], 0);
    assert.equal(cellMeta["typeMax"], 255);
    assert.equal(cellMeta["isSigned"], false);
    assert.equal(cellMeta["isFloat"], false);
    assert.equal(cellMeta["role"], "typed_variable");

    const ratio = ws.findSymbolsByName("ratio")[0]!;
    const ratioMeta = ratio.metadata as Record<string, unknown>;
    assert.equal(ratioMeta["typeName"], "float");
    assert.equal(ratioMeta["isFloat"], true);

    const hinted = ws.findSymbolsByName("signedHintVar")[0]!;
    const hintedMeta = hinted.metadata as Record<string, unknown>;
    assert.deepEqual(hintedMeta["linkTargets"], ["BMS_CellTemp"]);
    assert.equal(hintedMeta["typeMin"], -128);
    assert.equal(hintedMeta["typeMax"], 127);

    const rteWrite = ws.findSymbolsByName("Rte_Write_CellTempPort_BMS_CellTemp")[0]!;
    assert.ok(rteWrite);
    assert.equal(rteWrite.kind, "RteCall");
    assert.equal(rteWrite.ruleName, "CallExpression");
    const rteWriteMeta = rteWrite.metadata as Record<string, unknown>;
    assert.equal(rteWriteMeta["direction"], "write");
    assert.equal(rteWriteMeta["portName"], "CellTempPort");
    assert.equal(rteWriteMeta["elementName"], "BMS_CellTemp");
    assert.equal(rteWriteMeta["argVar"], "BMS_CellTemp");
    assert.equal(rteWriteMeta["requiresCorrespondence"], true);
    assert.equal(rteWriteMeta["role"], "rte_call");
    assert.deepEqual(rteWriteMeta["linkTargets"], ["CellTempPort", "BMS_CellTemp"]);

    const rteRead = ws.findSymbolsByName("Rte_Read_SensorPort_SensorVal")[0]!;
    assert.ok(rteRead);
    const rteReadMeta = rteRead.metadata as Record<string, unknown>;
    assert.equal(rteReadMeta["direction"], "read");
    assert.equal(rteReadMeta["portName"], "SensorPort");
    assert.equal(rteReadMeta["elementName"], "SensorVal");
    assert.equal(rteReadMeta["argVar"], "rawTemp");
    assert.deepEqual(rteReadMeta["linkTargets"], ["SensorPort", "SensorVal", "rawTemp"]);
  });
});
