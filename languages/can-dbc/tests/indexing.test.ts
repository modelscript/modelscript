// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canIndexCanDbc, getAllCanDbcModels, getCanDbcModel } from "../src/indexing.js";
import { canDbcLanguage } from "../src/language.js";

describe("CAN-DBC Workspace Indexing", () => {
  const sampleDbc = `VERSION "1.0"
BU_: VCU INV
BO_ 512 InverterTorque: 8 INV
 SG_ ActualTorque : 0|16@1- (0.1,0) [-500|500] "Nm" VCU
`;

  it("should detect indexable DBC files and index ECU nodes, messages, and signals", () => {
    assert.equal(canIndexCanDbc("powertrain.dbc"), true);
    assert.equal(canIndexCanDbc("notes.txt", sampleDbc), true);
    assert.equal(canIndexCanDbc("notes.txt", "hello world"), false);

    const ws = new UnifiedWorkspace(canDbcLanguage);
    ws.setDocument("powertrain.dbc", sampleDbc);

    const model = getCanDbcModel(ws, "powertrain.dbc");
    assert.ok(model);
    assert.equal(model.nodeCount, 2);
    assert.equal(model.messageCount, 1);
    assert.equal(model.signalCount, 1);

    const all = getAllCanDbcModels(ws);
    assert.equal(all.length, 1);
    assert.ok(ws.findSymbolsByName("InverterTorque").length >= 1);
    assert.ok(ws.findSymbolsByName("ActualTorque").length >= 1);
  });
});
