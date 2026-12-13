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
    const sigSyms = ws.findSymbolsByName("ActualTorque");
    assert.ok(sigSyms.length >= 1);
    const meta = sigSyms[0]!.metadata as Record<string, unknown>;
    assert.equal(meta["role"], "bus_signal");
    assert.equal(meta["requiresCorrespondence"], true);
    assert.equal(meta["isSigned"], true);
    assert.equal(meta["rawMin"], -32768);
    assert.equal(meta["rawMax"], 32767);
    assert.equal(meta["rangeMin"], -500);
    assert.equal(meta["rangeMax"], 500);
    assert.equal(meta["unit"], "Nm");
    assert.equal(meta["txNode"], "INV");
    assert.deepEqual(meta["rxNodes"], ["VCU"]);
    assert.deepEqual(meta["linkTargets"], ["ActualTorque"]);
  });

  it("should compute rangeMin/rangeMax from raw bounds when DBC [min|max] is [0|0] and handle up to 53 bits", () => {
    const fallbackDbc = `VERSION "1.0"
BU_: ECU1 ECU2
BO_ 256 Telemetry: 8 ECU1
 SG_ RawScaled : 0|12@1+ (0.5,-10) [0|0] "V" ECU2
 SG_ Wide53 : 0|53@1+ (1,0) [0|0] "" ECU2
`;
    const ws = new UnifiedWorkspace(canDbcLanguage);
    ws.setDocument("fallback.dbc", fallbackDbc);

    const scaled = ws.findSymbolsByName("RawScaled")[0]!.metadata as Record<string, unknown>;
    assert.equal(scaled["rawMin"], 0);
    assert.equal(scaled["rawMax"], 4095);
    assert.equal(scaled["rangeMin"], -10);
    assert.equal(scaled["rangeMax"], 4095 * 0.5 - 10);

    const wide = ws.findSymbolsByName("Wide53")[0]!.metadata as Record<string, unknown>;
    assert.equal(wide["rawMin"], 0);
    assert.equal(wide["rawMax"], Number.MAX_SAFE_INTEGER);
  });
});
