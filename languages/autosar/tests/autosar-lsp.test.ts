// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAutosarModel } from "../src/indexing.js";
import { autosarLanguage } from "../src/language.js";
import { executeAutosarAction, getAutosarDocumentSymbols, getAutosarHover, validateAutosar } from "../src/lsp.js";

const VALID_ARXML = `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR>
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>Brakes</SHORT-NAME>
      <ELEMENTS>
        <APPLICATION-SW-COMPONENT-TYPE>
          <SHORT-NAME>AbsController</SHORT-NAME>
          <PORTS>
            <P-PORT-PROTOTYPE>
              <SHORT-NAME>BrakePressureOut</SHORT-NAME>
              <PROVIDED-INTERFACE-TREF>/Brakes/PressureIf</PROVIDED-INTERFACE-TREF>
            </P-PORT-PROTOTYPE>
          </PORTS>
          <INTERNAL-BEHAVIORS>
            <SWC-INTERNAL-BEHAVIOR>
              <SHORT-NAME>Abs_IB</SHORT-NAME>
              <RUNNABLES>
                <RUNNABLE-ENTITY>
                  <SHORT-NAME>RE_ModulatePressure</SHORT-NAME>
                  <DATA-READ-ACCESSS/>
                  <DATA-WRITE-ACCESSS/>
                </RUNNABLE-ENTITY>
              </RUNNABLES>
              <EVENTS>
                <TIMING-EVENT>
                  <SHORT-NAME>TE_5ms</SHORT-NAME>
                  <START-ON-EVENT-REF>RE_ModulatePressure</START-ON-EVENT-REF>
                  <PERIOD>0.005</PERIOD>
                </TIMING-EVENT>
              </EVENTS>
            </SWC-INTERNAL-BEHAVIOR>
          </INTERNAL-BEHAVIORS>
        </APPLICATION-SW-COMPONENT-TYPE>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>`;

describe("AUTOSAR LSP Services & Workspace Index (@modelscript/autosar)", () => {
  it("should validate clean ARXML without diagnostics", () => {
    const diags = validateAutosar(VALID_ARXML);
    assert.equal(diags.length, 0);
  });

  it("should extract hierarchical document symbols", () => {
    const symbols = getAutosarDocumentSymbols(VALID_ARXML);
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.name, "Brakes");
    assert.equal(symbols[0]?.children?.length, 1);
    assert.equal(symbols[0]?.children?.[0]?.name, "AbsController");
  });

  it("should generate hover markdown for SWC elements", () => {
    const hover = getAutosarHover(VALID_ARXML, { line: 6, character: 15 });
    assert.ok(hover);
    assert.ok(hover?.contents.value.includes("AUTOSAR SWC `AbsController`"));
  });

  it("should execute custom actions: lint, to_modelica, to_sysml, to_dae, simulate_rte", async () => {
    const lintRes = await executeAutosarAction("lint", { content: VALID_ARXML });
    assert.ok(Array.isArray(lintRes));

    const moRes = await executeAutosarAction("to_modelica", { content: VALID_ARXML });
    assert.ok(typeof moRes === "string");
    assert.ok(moRes.includes("model AbsController"));

    const sysmlRes = await executeAutosarAction("to_sysml", { content: VALID_ARXML });
    assert.ok(typeof sysmlRes === "string");
    assert.ok(sysmlRes.includes("part def AbsController"));

    const daeRes = await executeAutosarAction("to_dae", { content: VALID_ARXML });
    assert.ok(daeRes.varCount >= 1);

    const rteRes = await executeAutosarAction("simulate_rte", { content: VALID_ARXML, duration: 0.02, dt: 0.005 });
    assert.ok(Array.isArray(rteRes));
    assert.ok(rteRes.length >= 3);
  });

  it("should index and resolve symbols across workspace via UnifiedWorkspace", () => {
    const ws = new UnifiedWorkspace(autosarLanguage);
    ws.setDocument("file:///workspace/abs.arxml", VALID_ARXML);

    assert.equal(ws.fileCount, 1);
    const results = ws.findSymbolsByName("AbsController");
    assert.equal(results.length, 1);
    assert.equal(results[0]?.name, "AbsController");
    assert.equal(results[0]?.kind, "Class");

    const portResults = ws.findSymbolsByName("BrakePressureOut");
    assert.equal(portResults.length, 1);
    assert.equal(portResults[0]?.kind, "Component");

    assert.ok(getAutosarModel(ws, "file:///workspace/abs.arxml")?.packages.has("Brakes"));

    const swcMeta = results[0]?.metadata as Record<string, unknown>;
    assert.equal(swcMeta["role"], "swc");
    const portMeta = portResults[0]?.metadata as Record<string, unknown>;
    assert.equal(portMeta["isPort"], true);
    assert.deepEqual(portMeta["linkTargets"], ["BrakePressureOut"]);

    const runnables = ws.findSymbolsByName("RE_ModulatePressure");
    assert.equal(runnables.length, 1);
    assert.equal(runnables[0]?.kind, "Function");
    assert.equal(runnables[0]?.ruleName, "RunnableEntity");
  });

  it("should index runnable symbols, I-SIGNAL, and I-SIGNAL-I-PDU with correspondence metadata", () => {
    const arxml = `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>BmsSwcPkg</SHORT-NAME>
      <ELEMENTS>
        <APPLICATION-SW-COMPONENT-TYPE>
          <SHORT-NAME>BmsApp</SHORT-NAME>
          <PORTS>
            <P-PORT-PROTOTYPE>
              <SHORT-NAME>CellTempPort</SHORT-NAME>
            </P-PORT-PROTOTYPE>
          </PORTS>
          <INTERNAL-BEHAVIORS>
            <SWC-INTERNAL-BEHAVIOR>
              <SHORT-NAME>BmsBehavior</SHORT-NAME>
              <RUNNABLES>
                <RUNNABLE-ENTITY>
                  <SHORT-NAME>RE_Telemetry</SHORT-NAME>
                  <SYMBOL>Bms_UpdateTelemetry</SYMBOL>
                </RUNNABLE-ENTITY>
              </RUNNABLES>
            </SWC-INTERNAL-BEHAVIOR>
          </INTERNAL-BEHAVIORS>
        </APPLICATION-SW-COMPONENT-TYPE>
        <I-SIGNAL>
          <SHORT-NAME>BMS_CellTemp</SHORT-NAME>
          <LENGTH>12</LENGTH>
        </I-SIGNAL>
        <I-SIGNAL-I-PDU>
          <SHORT-NAME>BMS_Status</SHORT-NAME>
          <LENGTH>8</LENGTH>
        </I-SIGNAL-I-PDU>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>`;
    const ws = new UnifiedWorkspace(autosarLanguage);
    ws.setDocument("file:///workspace/bms.arxml", arxml);

    const run = ws.findSymbolsByName("RE_Telemetry")[0]!;
    assert.equal(run.kind, "Function");
    assert.equal(run.ruleName, "RunnableEntity");
    assert.deepEqual((run.metadata as Record<string, unknown>)["linkTargets"], ["Bms_UpdateTelemetry"]);

    const sig = ws.findSymbolsByName("BMS_CellTemp")[0]!;
    assert.equal(sig.kind, "Variable");
    assert.equal(sig.ruleName, "ISignal");
    assert.equal((sig.metadata as Record<string, unknown>)["role"], "signal");
    assert.equal((sig.metadata as Record<string, unknown>)["bitLength"], 12);
    assert.deepEqual((sig.metadata as Record<string, unknown>)["linkTargets"], ["BMS_CellTemp"]);

    const pdu = ws.findSymbolsByName("BMS_Status")[0]!;
    assert.equal(pdu.kind, "Interface");
    assert.equal(pdu.ruleName, "ISignalIPdu");
    assert.equal((pdu.metadata as Record<string, unknown>)["role"], "pdu");
  });
});
