// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslAddSymbolOptions, DslIndexFileContext, DslSymbolInput } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexKbl, indexKblDocument } from "../src/indexing.js";
import { kblLanguage } from "../src/language.js";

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
    extension: ".kbl",
    language: "kbl",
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

describe("KBL XML CST indexing", () => {
  it("parses KBL XML CST with exact spans, cavities, ampacity, ASIL, and splice sharedResources", () => {
    const sample = `<?xml version="1.0" encoding="UTF-8"?>
<KBL_container id="K1">
  <Wire id="SPEC_035">
    <Cross_section_area>
      <Value_component>0.35</Value_component>
      <Unit_component>mm2</Unit_component>
    </Cross_section_area>
  </Wire>
  <Harness id="H1">
    <Id>BMS_KBL_Harness</Id>
    <Connector_occurrence id="CO_J1">
      <Id>J1</Id>
      <Safety_level>ASIL-D</Safety_level>
      <Contact_points>
        <Contact_point id="CP_J1_1">
          <Cavity_number>1</Cavity_number>
          <Signal_name>VBAT</Signal_name>
        </Contact_point>
      </Contact_points>
    </Connector_occurrence>
    <Splice_occurrence id="SO_SP1">
      <Id>SP1</Id>
    </Splice_occurrence>
    <Wire_occurrence id="WO_1">
      <Id>W_BMS.1</Id>
      <Part>SPEC_035</Part>
      <Length_information>
        <Length_value>
          <Value_component>4500</Value_component>
          <Unit_component>mm</Unit_component>
        </Length_value>
      </Length_information>
      <Signal_name>VBAT</Signal_name>
    </Wire_occurrence>
    <Connection id="C1">
      <Wire>WO_1</Wire>
      <Extremities>
        <Extremity><Contact_point>CP_J1_1</Contact_point></Extremity>
        <Extremity><Splice_occurrence>SO_SP1</Splice_occurrence></Extremity>
      </Extremities>
    </Connection>
  </Harness>
</KBL_container>
`;

    assert.equal(canIndexKbl("bms.kbl"), true);
    assert.equal(canIndexKbl("other.xml", "<VecContent/>"), false);
    assert.equal(kblLanguage.name, "kbl");
    assert.deepEqual(kblLanguage.fileExtensions, [".kbl"]);

    const { ctx, symbols } = createMockContext("bms.kbl", sample);
    indexKblDocument(ctx);

    const j1 = symbols.find((s) => s.name === "J1" && s.kind === "ConnectorOccurrence");
    assert.ok(j1);
    assert.ok(sample.slice(j1.startOffset, j1.endOffset).startsWith("<Connector_occurrence"));
    assert.ok(sample.slice(j1.startOffset, j1.endOffset).endsWith("</Connector_occurrence>"));

    const sp1 = symbols.find((s) => s.name === "SP1" && s.kind === "Splice");
    assert.ok(sp1);
    assert.equal(sp1.metadata["role"], "shared_resource");

    const cav = symbols.find((s) => s.name === "J1.1" && s.kind === "Cavity");
    assert.ok(cav);
    assert.equal(cav.metadata["connector"], "J1");
    assert.equal(cav.metadata["pin"], "1");
    assert.equal(cav.metadata["net"], "VBAT");
    assert.equal(cav.metadata["safetyLevel"], "ASIL-D");
    assert.equal(cav.metadata["isPort"], true);

    const wire = symbols.find((s) => s.name === "W_BMS.1" && s.kind === "WireOccurrence");
    assert.ok(wire);
    assert.equal(wire.metadata["gaugeMm2"], 0.35);
    assert.equal(wire.metadata["ampacityA"], 8);
    assert.equal(wire.metadata["lengthM"], 4.5);
    assert.equal(wire.metadata["net"], "VBAT");
    assert.equal(wire.metadata["safetyLevel"], "ASIL-D");
    assert.deepEqual(wire.metadata["sharedResources"], ["SP1"]);
  });
});
