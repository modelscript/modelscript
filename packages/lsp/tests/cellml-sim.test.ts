// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { registerSimulationEndpoints } from "../src/handlers/simulationEndpoints.js";

const HODGKIN_HUXLEY_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://www.cellml.org/cellml/2.0#" name="HodgkinHuxleyMembrane">
  <units name="ms"><unit prefix="milli" units="second"/></units>
  <units name="mV"><unit prefix="milli" units="volt"/></units>
  <component name="membrane">
    <variable name="t" units="ms" interface="public"/>
    <variable name="V" units="mV" initial_value="-75.0" interface="public"/>
    <variable name="Cm" units="dimensionless" initial_value="1.0"/>
    <variable name="I_ion" units="dimensionless" initial_value="0.0" interface="public"/>
  </component>
</model>`;

const DECAY_CELLML_ODE = `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://www.cellml.org/cellml/2.0#" name="ExponentialDecay">
  <units name="ms"><unit prefix="milli" units="second"/></units>
  <units name="mV"><unit prefix="milli" units="volt"/></units>
  <component name="membrane">
    <variable name="t" units="ms"/>
    <variable name="V" units="mV" initial_value="-75.0"/>
    <variable name="V_rest" units="mV" initial_value="-65.0"/>
    <variable name="tau" units="ms" initial_value="2.0"/>
    <math xmlns="http://www.w3.org/1998/Math/MathML">
      <apply>
        <eq/>
        <apply>
          <diff/>
          <bvar><ci>t</ci></bvar>
          <ci>V</ci>
        </apply>
        <apply>
          <divide/>
          <apply>
            <minus/>
            <ci>V_rest</ci>
            <ci>V</ci>
          </apply>
          <ci>tau</ci>
        </apply>
      </apply>
    </math>
  </component>
</model>`;

function createMockContext(docs: Record<string, { languageId: string; text: string }>) {
  const handlers = new Map<string, (params: any) => Promise<any>>();
  const mockContext: any = {
    connection: {
      onRequest: (method: string, handler: (params: any) => Promise<any>) => {
        handlers.set(method, handler);
      },
      onNotification: () => {},
      sendNotification: () => {},
      console: { info: () => {}, warn: () => {}, error: () => {} },
    },
    documents: {
      get: (uri: string) => {
        const entry = docs[uri];
        return entry ? { uri, languageId: entry.languageId, getText: () => entry.text } : undefined;
      },
    },
    parserService: { ensureLanguageParserLoaded: async () => {} },
    validationService: {
      flushValidation: async () => {},
      validateTextDocument: async () => {},
    },
    state: { activeValidationPromises: new Map() },
    workspaceManager: {},
  };
  registerSimulationEndpoints(mockContext);
  return handlers;
}

test("CellML Simulation Endpoint: simulates file:///embed_2/HodgkinHuxleyMembrane.cellml", async () => {
  const uri = "file:///embed_2/HodgkinHuxleyMembrane.cellml";
  const handlers = createMockContext({
    [uri]: { languageId: "cellml", text: HODGKIN_HUXLEY_TEMPLATE },
  });
  const simHandler = handlers.get("modelscript/simulate");
  assert.ok(simHandler, "Expected modelscript/simulate handler to be registered");

  const simRes = await simHandler({
    uri,
    startTime: 0,
    stopTime: 5.0,
    interval: 0.1,
  });

  assert.equal(simRes.error, undefined);
  assert.ok(Array.isArray(simRes.t) && simRes.t.length > 10);
  assert.equal(simRes.y.length, simRes.t.length);
  assert.ok(simRes.states.includes("membrane.V"));
  assert.ok(simRes.states.includes("membrane.Cm"));
  assert.ok(simRes.states.includes("membrane.I_ion"));
  assert.ok(!simRes.states.includes("membrane.t"));
  const vIdx = simRes.states.indexOf("membrane.V");
  assert.equal(simRes.y[0][vIdx], -75.0);
  assert.equal(simRes.variableMetadata?.["membrane.V"]?.unit, "mV");
  assert.ok(simRes.parameters?.some((p: any) => p.name === "membrane.V" && p.defaultValue === -75.0));
});

test("CellML Simulation Endpoint: integrates ODEs and applies parameterOverrides", async () => {
  const uri = "file:///workspace/decay.xml";
  const handlers = createMockContext({
    [uri]: { languageId: "xml", text: DECAY_CELLML_ODE },
  });
  const simHandler = handlers.get("modelscript/simulate");
  assert.ok(simHandler);

  const simRes = await simHandler({
    uri,
    startTime: 0,
    stopTime: 10.0,
    interval: 0.05,
    parameterOverrides: { "membrane.V_rest": -60.0 },
  });

  assert.equal(simRes.error, undefined);
  const vIdx = simRes.states.indexOf("membrane.V");
  assert.ok(vIdx >= 0);
  const vStart = simRes.y[0][vIdx];
  const vEnd = simRes.y[simRes.y.length - 1][vIdx];
  assert.equal(vStart, -75.0);
  // After 5 time constants (10 / 2), V should relax close to -60 mV
  assert.ok(Math.abs(vEnd - -60.0) < 0.2, `Expected V to relax near -60.0 mV, got ${vEnd}`);
});
