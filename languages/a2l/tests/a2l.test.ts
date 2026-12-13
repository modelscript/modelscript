// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslAddSymbolOptions, DslIndexFileContext, DslSymbolInput } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexA2l, indexA2lDocument } from "../src/indexing.js";
import { a2lLanguage } from "../src/language.js";

interface RecordedSymbol {
  id: number;
  name: string;
  kind: string;
  parentId: number | null;
  startOffset: number;
  endOffset: number;
  metadata: Record<string, unknown>;
  options: DslAddSymbolOptions | undefined;
}

function createMockContext(
  uri: string,
  text: string,
): {
  ctx: DslIndexFileContext;
  symbols: RecordedSymbol[];
} {
  const symbols: RecordedSymbol[] = [];
  let nextId = 1;
  const ctx: DslIndexFileContext = {
    uri,
    text,
    extension: ".a2l",
    language: "a2l",
    emitSymbol(sym: DslSymbolInput): number {
      return this.addSymbol(
        sym.name,
        sym.kind,
        sym.parentId ?? null,
        sym.startOffset ?? 0,
        sym.endOffset ?? 0,
        sym.metadata as Record<string, unknown> | undefined,
        {
          ruleName: sym.ruleName,
          namePath: sym.namePath,
        },
      );
    },
    addSymbol(name, kind, parentId = null, startOffset = 0, endOffset = 0, metadata = {}, options) {
      const id = nextId++;
      symbols.push({ id, name, kind, parentId, startOffset, endOffset, metadata, options });
      return id;
    },
    getFileIndex: () => ({}),
    setParsedModel: () => {},
    getParsedModel: () => undefined,
    getDocumentText: () => undefined,
    listDocumentUris: () => [],
    findCompanionUri: () => undefined,
  };
  return { ctx, symbols };
}

describe("A2L ASAP2 CST indexing", () => {
  it("parses MEASUREMENT and CHARACTERISTIC blocks with exact byte offsets and calibration metadata", () => {
    const sample = `ASAP2_VERSION 1 71
/begin PROJECT BmsProject "BMS Calibration"
  /begin MODULE BmsEcu "BMS Control Module"
    /begin RECORD_LAYOUT RL_UWORD
      FNC_VALUES 1 UWORD COLUMN_DIR DIRECT
    /end RECORD_LAYOUT

    /begin COMPU_METHOD CM_Temp "Temp conversion" RAT_FUNC "%6.2" "degC"
      COEFFS 0 1 40 0 0 1
    /end COMPU_METHOD

    /begin MEASUREMENT SensorTemp "Coolant temperature"
      SWORD CM_Temp 1 0 -40.0 150.0
      ECU_ADDRESS 0x20001040
      PHYS_UNIT "degC"
      SYMBOL_LINK "g_sensorTemp" 0
      /begin ANNOTATION
        ANNOTATION_LABEL "Safety"
      /end ANNOTATION
    /end MEASUREMENT

    /begin CHARACTERISTIC MaxChargeCurrent "Max charge current"
      VALUE 0x80002000 RL_UWORD 0 NO_COMPU_METHOD 0.0 250.0
      PHYS_UNIT "A"
      SYMBOL_LINK "cal_maxChargeCurrent" 0
    /end CHARACTERISTIC

    /begin MEASUREMENT BusVoltage "Pack voltage"
      FLOAT32_IEEE NO_COMPU_METHOD 1 0 0.0 800.0
      ECU_ADDRESS 0x20001044
      PHYS_UNIT "V"
    /end MEASUREMENT
  /end MODULE
/end PROJECT
`;

    assert.equal(canIndexA2l("bms.a2l"), true);
    assert.equal(canIndexA2l("notes.txt", "hello"), false);
    assert.equal(a2lLanguage.name, "a2l");
    assert.deepEqual(a2lLanguage.fileExtensions, [".a2l"]);

    const { ctx, symbols } = createMockContext("bms.a2l", sample);
    indexA2lDocument(ctx);

    const tempMeas = symbols.find((s) => s.name === "SensorTemp" && s.kind === "Measurement");
    assert.ok(tempMeas);
    assert.equal(tempMeas.metadata["datatype"], "SWORD");
    assert.equal(tempMeas.metadata["isSigned"], true);
    assert.equal(tempMeas.metadata["isFloat"], false);
    assert.equal(tempMeas.metadata["rangeMin"], -40);
    assert.equal(tempMeas.metadata["rangeMax"], 150);
    assert.equal(tempMeas.metadata["unit"], "degC");
    assert.equal(tempMeas.metadata["ecuAddress"], 0x20001040);
    assert.deepEqual(tempMeas.metadata["linkTargets"], ["g_sensorTemp", "SensorTemp"]);
    assert.equal(tempMeas.metadata["role"], "calibration_symbol");
    assert.ok(sample.slice(tempMeas.startOffset, tempMeas.endOffset).startsWith("/begin MEASUREMENT"));
    assert.ok(sample.slice(tempMeas.startOffset, tempMeas.endOffset).endsWith("/end MEASUREMENT"));

    const charSym = symbols.find((s) => s.name === "MaxChargeCurrent" && s.kind === "Characteristic");
    assert.ok(charSym);
    assert.equal(charSym.metadata["datatype"], "UWORD");
    assert.equal(charSym.metadata["isSigned"], false);
    assert.equal(charSym.metadata["isFloat"], false);
    assert.equal(charSym.metadata["rangeMin"], 0);
    assert.equal(charSym.metadata["rangeMax"], 250);
    assert.equal(charSym.metadata["unit"], "A");
    assert.equal(charSym.metadata["ecuAddress"], 0x80002000);
    assert.deepEqual(charSym.metadata["linkTargets"], ["cal_maxChargeCurrent", "MaxChargeCurrent"]);
    assert.equal(charSym.metadata["role"], "calibration_symbol");
    assert.ok(sample.slice(charSym.startOffset, charSym.endOffset).startsWith("/begin CHARACTERISTIC"));
    assert.ok(sample.slice(charSym.startOffset, charSym.endOffset).endsWith("/end CHARACTERISTIC"));

    const voltMeas = symbols.find((s) => s.name === "BusVoltage" && s.kind === "Measurement");
    assert.ok(voltMeas);
    assert.equal(voltMeas.metadata["datatype"], "FLOAT32_IEEE");
    assert.equal(voltMeas.metadata["isSigned"], true);
    assert.equal(voltMeas.metadata["isFloat"], true);
    assert.deepEqual(voltMeas.metadata["linkTargets"], ["BusVoltage"]);
  });
});
