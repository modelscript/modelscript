// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslAddSymbolOptions, DslIndexFileContext, DslSymbolInput } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canIndexWireViz,
  computeCopperAmpacity85C,
  indexWireVizDocument,
  normalizeGaugeMm2,
  normalizeLengthM,
  normalizeSafetyLevel,
} from "../src/indexing.js";
import { wirevizLanguage } from "../src/language.js";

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
    extension: ".wireviz.yml",
    language: "wireviz",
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

describe("WireViz YAML CST indexing", () => {
  it("normalizes gauge, length, ASIL, and 85C copper ampacity", () => {
    assert.equal(normalizeGaugeMm2("0.35 mm2"), 0.35);
    assert.equal(computeCopperAmpacity85C(0.35), 8);
    assert.equal(computeCopperAmpacity85C(1.5), 22);
    const awg22 = normalizeGaugeMm2("22 AWG");
    assert.ok(awg22 !== undefined && awg22 > 0.3 && awg22 < 0.36);
    assert.equal(normalizeLengthM("4.5 m"), 4.5);
    assert.equal(normalizeSafetyLevel("ASIL D"), "ASIL-D");
    assert.equal(normalizeSafetyLevel("qm"), "QM");
  });

  it("walks YAML AST with exact byte offsets and propagates splice sharedResources & ASIL", () => {
    const sample = `metadata:
  title: BMS_Harness
connectors:
  J1:
    type: Molex Mini-Fit
    pinlabels: [VBAT, CAN_H]
    asil: ASIL-D
  SP1:
    type: Splice
    style: simple
    pinlabels: [VBAT]
  Heater_Plug:
    type: Deutsch DT
    pinlabels: [HTR]
    asil: QM
cables:
  W_BMS_MAIN:
    gauge: 0.35 mm2
    length: 4.5 m
    colors: [RD]
  W_HEATER:
    gauge: 1.5 mm2
    length: 1.0 m
    colors: [OG]
connections:
  -
    - J1: [1]
    - W_BMS_MAIN: [1]
    - SP1: [1]
  -
    - Heater_Plug: [1]
    - W_HEATER: [1]
    - SP1: [2]
`;

    assert.equal(canIndexWireViz("harness.wireviz.yml"), true);
    assert.equal(canIndexWireViz("harness.wv.yml"), true);
    assert.equal(canIndexWireViz("ci.yml", "name: CI\non: push"), false);
    assert.equal(wirevizLanguage.name, "wireviz");
    assert.deepEqual(wirevizLanguage.fileExtensions, [".wireviz.yml", ".wv.yml"]);

    const { ctx, symbols } = createMockContext("harness.wireviz.yml", sample);
    indexWireVizDocument(ctx);

    const j1 = symbols.find((s) => s.name === "J1" && s.kind === "Connector");
    assert.ok(j1);
    assert.ok(j1.startOffset > 0 && j1.endOffset > j1.startOffset);
    assert.ok(sample.slice(j1.startOffset, j1.endOffset).includes("Molex Mini-Fit"));

    const sp1 = symbols.find((s) => s.name === "SP1" && s.kind === "Splice");
    assert.ok(sp1);
    assert.equal(sp1.metadata["role"], "shared_resource");

    const j1Pin1 = symbols.find((s) => s.name === "J1.1" && s.kind === "Cavity");
    assert.ok(j1Pin1);
    assert.equal(j1Pin1.metadata["connector"], "J1");
    assert.equal(j1Pin1.metadata["pin"], "1");
    assert.equal(j1Pin1.metadata["net"], "VBAT");
    assert.equal(j1Pin1.metadata["safetyLevel"], "ASIL-D");
    assert.equal(j1Pin1.metadata["isPort"], true);

    const wBms = symbols.find((s) => s.name === "W_BMS_MAIN.1" && s.kind === "Wire");
    assert.ok(wBms);
    assert.equal(wBms.metadata["gaugeMm2"], 0.35);
    assert.equal(wBms.metadata["ampacityA"], 8);
    assert.equal(wBms.metadata["lengthM"], 4.5);
    assert.equal(wBms.metadata["net"], "VBAT");
    assert.equal(wBms.metadata["safetyLevel"], "ASIL-D");
    assert.deepEqual(wBms.metadata["sharedResources"], ["SP1"]);

    const wHeater = symbols.find((s) => s.name === "W_HEATER.1" && s.kind === "Wire");
    assert.ok(wHeater);
    assert.equal(wHeater.metadata["gaugeMm2"], 1.5);
    assert.equal(wHeater.metadata["ampacityA"], 22);
    assert.equal(wHeater.metadata["safetyLevel"], "QM");
    assert.deepEqual(wHeater.metadata["sharedResources"], ["SP1"]);
  });
});
