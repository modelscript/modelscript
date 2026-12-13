// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslAddSymbolOptions, DslIndexFileContext, DslSymbolInput } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexLinLdf, indexLinLdfDocument } from "../src/indexing.js";
import { linLdfLanguage } from "../src/language.js";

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
    extension: ".ldf",
    language: "lin-ldf",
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

describe("LIN LDF CST indexing", () => {
  it("tokenizes and parses Nodes, Signals, Frames, Signal_encoding_types, and Signal_representation with exact offsets", () => {
    const sample = `LIN_description_file;
LIN_protocol_version = "2.1";
LIN_speed = 19.2 kbps;

Nodes {
  Master: ECM, 5 ms, 0.1 ms;
  Slaves: BmsSensor, PumpNode;
}

Signals {
  SensorTemp: 8, 0, BmsSensor, ECM;
  PumpDuty: 8, 0, ECM, PumpNode;
}

Frames {
  BmsStatusFrame: 0x10, BmsSensor, 8 {
    SensorTemp, 0;
  }
  PumpCmdFrame: 17, ECM, 4 {
    PumpDuty, 0;
  }
}

Signal_encoding_types {
  TempEnc {
    physical_value, 0, 255, 1.0, -40.0, "degC";
    logical_value, 255, "Error";
  }
  DutyEnc {
    physical_value, 0, 100, 1.0, 0.0, "%";
  }
}

Signal_representation {
  TempEnc: SensorTemp;
  DutyEnc: PumpDuty;
}
`;

    assert.equal(canIndexLinLdf("bms.ldf"), true);
    assert.equal(canIndexLinLdf("notes.txt", "hello"), false);
    assert.equal(linLdfLanguage.name, "lin-ldf");
    assert.deepEqual(linLdfLanguage.fileExtensions, [".ldf"]);

    const { ctx, symbols } = createMockContext("bms.ldf", sample);
    indexLinLdfDocument(ctx);

    const ecm = symbols.find((s) => s.name === "ECM" && s.kind === "LinNode");
    assert.ok(ecm);
    assert.equal(ecm.metadata["nodeRole"], "master");
    assert.ok(sample.slice(ecm.startOffset, ecm.endOffset).includes("ECM"));

    const bmsSlave = symbols.find((s) => s.name === "BmsSensor" && s.kind === "LinNode");
    assert.ok(bmsSlave);
    assert.equal(bmsSlave.metadata["nodeRole"], "slave");

    const frame = symbols.find((s) => s.name === "BmsStatusFrame" && s.kind === "LinFrame");
    assert.ok(frame);
    assert.equal(frame.metadata["frameId"], 0x10);
    assert.equal(frame.metadata["frameSize"], 8);
    assert.ok(sample.slice(frame.startOffset, frame.endOffset).startsWith("BmsStatusFrame"));
    assert.ok(sample.slice(frame.startOffset, frame.endOffset).endsWith("}"));

    const sigTemp = symbols.find((s) => s.name === "SensorTemp" && s.kind === "LinSignal");
    assert.ok(sigTemp);
    assert.equal(sigTemp.metadata["rangeMin"], -40);
    assert.equal(sigTemp.metadata["rangeMax"], 215);
    assert.equal(sigTemp.metadata["rawMin"], 0);
    assert.equal(sigTemp.metadata["rawMax"], 255);
    assert.equal(sigTemp.metadata["isSigned"], true);
    assert.equal(sigTemp.metadata["unit"], "degC");
    assert.equal(sigTemp.metadata["requiresCorrespondence"], true);
    assert.deepEqual(sigTemp.metadata["linkTargets"], ["SensorTemp"]);
    assert.equal(sigTemp.metadata["role"], "bus_signal");
    assert.ok(sample.slice(sigTemp.startOffset, sigTemp.endOffset).startsWith("SensorTemp:"));

    const sigDuty = symbols.find((s) => s.name === "PumpDuty" && s.kind === "LinSignal");
    assert.ok(sigDuty);
    assert.equal(sigDuty.metadata["rangeMin"], 0);
    assert.equal(sigDuty.metadata["rangeMax"], 100);
    assert.equal(sigDuty.metadata["isSigned"], false);
    assert.equal(sigDuty.metadata["unit"], "%");
  });
});
