// SPDX-License-Identifier: AGPL-3.0-or-later

import { SidecarLayoutStorage } from "@modelscript/diagram/layout-storage";
import assert from "node:assert/strict";
import test from "node:test";
import { GenericDSLDiagramBackend } from "../src/diagram/generic-dsl-diagram-backend.js";
import { createDiagramDispatch } from "../src/diagramApi.js";
import { registerSimulationEndpoints } from "../src/handlers/simulationEndpoints.js";
import { registerAerospaceControlsPlugins } from "../src/registry/clusters/aerospace-controls-plugins.js";

const UAV_XML = `<?xml version="1.0"?>
<fdm_config name="MediumAltitudeUAV" version="2.0" release="PRODUCTION">
  <metrics>
    <wingarea unit="M2"> 6.40 </wingarea>
    <wingspan unit="M"> 8.50 </wingspan>
    <chord unit="M"> 0.75 </chord>
    <location name="AERORP" unit="M">
      <x> 2.20 </x>
      <y> 0.0 </y>
      <z> 0.0 </z>
    </location>
  </metrics>
  <mass_balance>
    <emptywt unit="KG"> 185.0 </emptywt>
    <location name="CG" unit="M">
      <x> 2.12 </x>
      <y> 0.0 </y>
      <z> 0.0 </z>
    </location>
    <ixx unit="KG*M2"> 94.0 </ixx>
    <iyy unit="KG*M2"> 142.0 </iyy>
    <izz unit="KG*M2"> 218.0 </izz>
  </mass_balance>
  <ground_reactions>
    <contact type="BOGEY" name="NOSE">
      <location unit="M"> <x> 0.65 </x> <y> 0.0 </y> <z> -0.68 </z> </location>
    </contact>
  </ground_reactions>
  <propulsion>
    <engine name="UAV_Turboprop">
      <location unit="M"> <x> 0.40 </x> <y> 0.0 </y> <z> 0.0 </z> </location>
      <max_thrust> 220.0 </max_thrust>
    </engine>
  </propulsion>
  <flight_control name="PitchAutopilot">
    <channel name="Pitch">
      <summer name="PitchError">
        <input>ap/theta-cmd-rad</input>
        <input>-attitude/theta-rad</input>
      </summer>
    </channel>
  </flight_control>
  <aerodynamics>
    <axis name="LIFT">
      <function name="aero/coefficient/CLalpha">
        <product>
          <property>aero/qbar-psf</property>
          <property>metrics/Sw-sqft</property>
          <value> 5.10 </value>
        </product>
      </function>
    </axis>
  </aerodynamics>
</fdm_config>`;

test("JSBSim Diagram Dispatch: Renders actual XML model and persists sidecar layout edits", async () => {
  registerAerospaceControlsPlugins();

  const uri = "file:///workspace/model.xml";
  const sidecarFiles = new Map<string, string>();
  const fsBridge = {
    readFile: async (p: string) => sidecarFiles.get(p) ?? null,
    writeFile: async (p: string, content: string) => {
      sidecarFiles.set(p, content);
    },
    exists: async (p: string) => sidecarFiles.has(p),
  };

  const generic = new GenericDSLDiagramBackend({
    getDocumentText: (u) => (u === uri ? UAV_XML : undefined),
    getLayoutStorage: () => new SidecarLayoutStorage({ fsBridge }),
  });

  const dispatch = createDiagramDispatch({ generic });
  const data = await dispatch.getData({ uri, documentText: UAV_XML });
  assert.ok(data, "Expected JSBSim diagram data");
  assert.equal(data.metadata?.layoutEditable, true);

  const fuselage = data.nodes.find((n) => n.id === "fuselage");
  const wing = data.nodes.find((n) => n.id === "wing_main");
  assert.equal(fuselage?.label, "MediumAltitudeUAV");
  assert.equal(wing?.label, "Main Wing (Span: 8.5 m, Chord: 0.75 m)");
  assert.ok(data.nodes.some((n) => n.id === "fcs_Pitch"));

  const editRes = await dispatch.applyEdits({
    uri,
    seq: 1,
    actions: [
      {
        type: "move",
        items: [{ id: "wing_main", name: "wing_main", x: 512, y: 288, width: 340, height: 46 }],
      },
    ],
  });

  assert.equal(editRes.sidecarUri, "file:///workspace/model.xml.layout");
  assert.ok(editRes.sidecarContent, "Expected sidecarContent on move");
  const parsedSidecar = JSON.parse(editRes.sidecarContent);
  assert.equal(parsedSidecar.elements.wing_main.x, 512);
  assert.equal(parsedSidecar.elements.wing_main.y, 288);

  // Verify explicit sidecarContent passed into getData overrides positions
  const reloaded = await dispatch.getData({
    uri,
    documentText: UAV_XML,
    sidecarContent: JSON.stringify({
      elements: {
        wing_main: { x: 640, y: 310, width: 340, height: 46 },
      },
    }),
  });
  const movedWing = reloaded?.nodes.find((n) => n.id === "wing_main");
  assert.equal(movedWing?.x, 640);
  assert.equal(movedWing?.y, 310);
});

test("JSBSim Simulation Endpoint: modelscript/simulate simulates .xml <fdm_config> models", async () => {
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
      get: (uri: string) =>
        uri === "file:///workspace/model.xml" ? { uri, languageId: "xml", getText: () => UAV_XML } : undefined,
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
  const simHandler = handlers.get("modelscript/simulate");
  assert.ok(simHandler, "Expected modelscript/simulate handler to be registered");

  const simRes = await simHandler({
    uri: "file:///workspace/model.xml",
    startTime: 0,
    stopTime: 2.0,
    interval: 0.02,
  });

  assert.equal(simRes.error, undefined);
  assert.ok(Array.isArray(simRes.t) && simRes.t.length > 10);
  assert.ok(Array.isArray(simRes.y) && simRes.y.length === simRes.t.length);
  assert.ok(simRes.states.includes("altitude_ft"));
  assert.ok(simRes.states.includes("speed_fps"));
  assert.ok(simRes.states.includes("pitch_deg"));
});
