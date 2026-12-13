// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslAddSymbolOptions, DslIndexFileContext, DslSymbolInput } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexVec, indexVecDocument } from "../src/indexing.js";
import { vecLanguage } from "../src/language.js";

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
    extension: ".vec",
    language: "vec",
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

describe("VEC XML CST indexing", () => {
  it("parses VEC XML CST with exact spans, cavities, ampacity, ASIL, and splice sharedResources", () => {
    const sample = `<?xml version="1.0" encoding="UTF-8"?>
<vec:VecContent xmlns:vec="http://www.prostep.org/ecad-if/2011/vec" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <DocumentVersion id="DV1">
    <DocumentNumber>VEC_BMS_HARNESS</DocumentNumber>
    <Specification xsi:type="vec:WireSpecification" id="WS_035">
      <CoreSpecification id="CS_035">
        <CrossSectionArea>
          <ValueComponent>0.35</ValueComponent>
          <UnitComponent>mm2</UnitComponent>
        </CrossSectionArea>
      </CoreSpecification>
    </Specification>
    <Specification xsi:type="vec:CompositionSpecification" id="COMP_SPEC">
      <Component id="COMP_J1">
        <Identification>J1</Identification>
        <AsilLevel>ASIL-D</AsilLevel>
        <Role xsi:type="vec:ConnectorHousingRole" id="ROLE_J1">
          <SlotReference>
            <CavityReference id="CAV_J1_1">
              <CavityNumber>1</CavityNumber>
              <Signal>VBAT</Signal>
            </CavityReference>
          </SlotReference>
        </Role>
      </Component>
      <Component id="COMP_SP1">
        <Identification>SP1</Identification>
        <Role xsi:type="vec:SpliceRole" id="ROLE_SP1" />
      </Component>
      <Component id="COMP_W1">
        <Identification>W_BMS.1</Identification>
        <Role xsi:type="vec:WireRole" id="ROLE_W1">
          <WireSpecification>WS_035</WireSpecification>
          <WireElementReference id="WER_1">
            <WireLength>
              <LengthValue>
                <ValueComponent>4.5</ValueComponent>
                <UnitComponent>m</UnitComponent>
              </LengthValue>
            </WireLength>
          </WireElementReference>
        </Role>
      </Component>
      <Connection id="CONN_1">
        <ConnectionEnd><ConnectedWireElement>WER_1</ConnectedWireElement></ConnectionEnd>
        <ConnectionEnd><ConnectedCavity>CAV_J1_1</ConnectedCavity></ConnectionEnd>
        <ConnectionEnd><ConnectedComponent>COMP_SP1</ConnectedComponent></ConnectionEnd>
      </Connection>
    </Specification>
  </DocumentVersion>
</vec:VecContent>
`;

    assert.equal(canIndexVec("bms.vec"), true);
    assert.equal(canIndexVec("other.xml", "<KBL_container/>"), false);
    assert.equal(vecLanguage.name, "vec");
    assert.deepEqual(vecLanguage.fileExtensions, [".vec"]);

    const { ctx, symbols } = createMockContext("bms.vec", sample);
    indexVecDocument(ctx);

    const j1 = symbols.find((s) => s.name === "J1" && s.kind === "ConnectorHousingRole");
    assert.ok(j1);
    assert.ok(sample.slice(j1.startOffset, j1.endOffset).startsWith("<Role"));
    assert.ok(sample.slice(j1.startOffset, j1.endOffset).endsWith("</Role>"));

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

    const wire = symbols.find((s) => s.name === "W_BMS.1" && s.kind === "WireRole");
    assert.ok(wire);
    assert.equal(wire.metadata["gaugeMm2"], 0.35);
    assert.equal(wire.metadata["ampacityA"], 8);
    assert.equal(wire.metadata["lengthM"], 4.5);
    assert.equal(wire.metadata["net"], "VBAT");
    assert.equal(wire.metadata["safetyLevel"], "ASIL-D");
    assert.deepEqual(wire.metadata["sharedResources"], ["SP1"]);
  });
});
