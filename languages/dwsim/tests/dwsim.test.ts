// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  DwsimErrorCode,
  dwsimLanguage,
  executeDwsimAction,
  getDwsimDocumentSymbols,
  getDwsimHover,
  lintDwsim,
  lowerDwsimToDae,
  parseDwsim,
  validateDwsim,
} from "../src/index.js";

const VALID_DWSIM_FLOWSHEET = `<?xml version="1.0" encoding="utf-8"?>
<DWSIM_Simulation_Data>
  <GeneralInfo>
    <SimulationName>WaterHeaterTrain</SimulationName>
    <BuildVersion>8.6.5</BuildVersion>
  </GeneralInfo>
  <Compounds>
    <Compound>
      <Name>Water</Name>
      <CAS_Number>7732-18-5</CAS_Number>
      <Molar_Weight>18.01528</Molar_Weight>
    </Compound>
  </Compounds>
  <PropertyPackages>
    <PropertyPackage>
      <UniqueID>PP_SRK</UniqueID>
      <ComponentName>SteamTables</ComponentName>
      <Type>SteamTablesPropertyPackage</Type>
    </PropertyPackage>
  </PropertyPackages>
  <SimulationObjects>
    <SimulationObject>
      <Name>FEED-1</Name>
      <Tag>ColdWaterFeed</Tag>
      <Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type>
      <PropertyPackage>PP_SRK</PropertyPackage>
      <Phases>
        <Phase>
          <Properties>
            <temperature>298.15</temperature>
            <pressure>101325</pressure>
            <massflow>2.5</massflow>
            <heatCapacityCp>4184</heatCapacityCp>
          </Properties>
          <Compounds>
            <Compound Name="Water" MoleFraction="1.0"/>
          </Compounds>
        </Phase>
      </Phases>
    </SimulationObject>
    <SimulationObject>
      <Name>Q-101</Name>
      <Tag>HeaterDuty</Tag>
      <Type>DWSIM.Thermodynamics.Streams.EnergyStream</Type>
      <EnergyFlow>50000</EnergyFlow>
    </SimulationObject>
    <SimulationObject>
      <Name>HX-101</Name>
      <Tag>PreHeater</Tag>
      <Type>DWSIM.UnitOperations.UnitOperations.Heater</Type>
      <PropertyPackage>PP_SRK</PropertyPackage>
      <DeltaP>5000</DeltaP>
      <InletStreams>
        <StreamRef ID="FEED-1"/>
      </InletStreams>
      <OutletStreams>
        <StreamRef ID="PROD-1"/>
      </OutletStreams>
      <EnergyStreams>
        <StreamRef ID="Q-101"/>
      </EnergyStreams>
    </SimulationObject>
    <SimulationObject>
      <Name>PROD-1</Name>
      <Tag>HotWaterOutlet</Tag>
      <Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type>
      <PropertyPackage>PP_SRK</PropertyPackage>
      <Temperature>302.93</Temperature>
      <Pressure>96325</Pressure>
      <MassFlow>2.5</MassFlow>
    </SimulationObject>
  </SimulationObjects>
  <Connections>
    <Connection FromID="FEED-1" ToID="HX-101" StreamID="FEED-1" Kind="material"/>
    <Connection FromID="HX-101" ToID="PROD-1" StreamID="PROD-1" Kind="material"/>
    <Connection FromID="Q-101" ToID="HX-101" StreamID="Q-101" Kind="energy"/>
  </Connections>
</DWSIM_Simulation_Data>`;

test("DWSIM Parser: parses SimulationObjects, PropertyPackages, Streams, UnitOps, and Connections", () => {
  const doc = parseDwsim(VALID_DWSIM_FLOWSHEET, "water_heater.dwsim.xml");
  const m = doc.model;

  assert.equal(m.hasSimulationDataElement, true);
  assert.equal(m.name, "WaterHeaterTrain");
  assert.equal(m.info.buildVersion, "8.6.5");
  assert.equal(m.compounds.length, 1);
  assert.equal(m.compounds[0]!.name, "Water");

  assert.equal(m.propertyPackages.length, 1);
  assert.equal(m.propertyPackages[0]!.id, "PP_SRK");
  assert.equal(m.propertyPackages[0]!.name, "SteamTables");

  assert.equal(m.materialStreams.length, 2);
  const feed = m.materialStreams[0]!;
  assert.equal(feed.name, "FEED-1");
  assert.equal(feed.temperatureK, 298.15);
  assert.equal(feed.pressurePa, 101325);
  assert.equal(feed.massFlowKgS, 2.5);
  assert.equal(feed.composition.get("Water"), 1.0);

  assert.equal(m.energyStreams.length, 1);
  assert.equal(m.energyStreams[0]!.energyFlowW, 50000);

  assert.equal(m.unitOperations.length, 1);
  const hx = m.unitOperations[0]!;
  assert.equal(hx.name, "HX-101");
  assert.deepEqual(hx.inletStreamIds, ["FEED-1"]);
  assert.deepEqual(hx.outletStreamIds, ["PROD-1"]);
  assert.deepEqual(hx.energyStreamIds, ["Q-101"]);
  assert.equal(hx.pressureDropPa, 5000);

  assert.equal(m.connections.length, 3);
  assert.equal(dwsimLanguage.name, "dwsim");
});

test("DWSIM Linter: returns 0 diagnostics on valid flowsheet", () => {
  const doc = parseDwsim(VALID_DWSIM_FLOWSHEET);
  const diags = lintDwsim(doc);
  assert.equal(diags.length, 0);
});

test("DWSIM Linter: detects missing property package, dangling connections, and non-positive T/P", () => {
  const flawed = `<?xml version="1.0" encoding="utf-8"?>
<DWSIM_Simulation_Data>
  <GeneralInfo><SimulationName>FlawedFlowsheet</SimulationName></GeneralInfo>
  <PropertyPackages/>
  <SimulationObjects>
    <SimulationObject>
      <Name>S1</Name>
      <Type>MaterialStream</Type>
      <PropertyPackage>MISSING_PKG</PropertyPackage>
      <Temperature>-10</Temperature>
      <Pressure>0</Pressure>
      <MassFlow>-1.5</MassFlow>
    </SimulationObject>
    <SimulationObject>
      <Name>U1</Name>
      <Type>Pump</Type>
      <InletStreams><StreamRef ID="S1"/></InletStreams>
      <OutletStreams><StreamRef ID="GHOST_OUT"/></OutletStreams>
    </SimulationObject>
  </SimulationObjects>
</DWSIM_Simulation_Data>`;

  const doc = parseDwsim(flawed);
  const diags = lintDwsim(doc);

  assert.ok(diags.some((d) => d.code === DwsimErrorCode.MISSING_PROPERTY_PACKAGE.code));
  assert.ok(diags.some((d) => d.code === DwsimErrorCode.UNRESOLVED_PROPERTY_PACKAGE.code));
  assert.ok(diags.some((d) => d.code === DwsimErrorCode.INVALID_STREAM_TEMPERATURE.code));
  assert.ok(diags.some((d) => d.code === DwsimErrorCode.INVALID_STREAM_PRESSURE.code));
  assert.ok(diags.some((d) => d.code === DwsimErrorCode.NEGATIVE_MASS_FLOW.code));
  assert.ok(diags.some((d) => d.code === DwsimErrorCode.DANGLING_STREAM_CONNECTION.code));
});

test("DWSIM Linter: detects missing DWSIM_Simulation_Data root element", () => {
  const doc = parseDwsim(`<?xml version="1.0"?><InvalidRoot/>`);
  const diags = lintDwsim(doc);
  assert.equal(diags.length, 1);
  assert.equal(diags[0]!.code, DwsimErrorCode.MISSING_SIMULATION_DATA.code);
});

test("DWSIM DAE Lowering: lowers stream T/P/flow and unit energy balance into structurally square DAEBuilder", () => {
  const doc = parseDwsim(VALID_DWSIM_FLOWSHEET);
  const dae = lowerDwsimToDae(doc);

  assert.notEqual(dae.lookupVariable("T_ColdWaterFeed"), -1);
  assert.notEqual(dae.lookupVariable("P_ColdWaterFeed"), -1);
  assert.notEqual(dae.lookupVariable("m_dot_ColdWaterFeed"), -1);
  assert.notEqual(dae.lookupVariable("h_ColdWaterFeed"), -1);
  assert.notEqual(dae.lookupVariable("T_HotWaterOutlet"), -1);
  assert.notEqual(dae.lookupVariable("Q_HeaterDuty"), -1);
  assert.notEqual(dae.lookupVariable("Q_duty_PreHeater"), -1);
  assert.notEqual(dae.lookupVariable("dP_PreHeater"), -1);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");
});

test("DWSIM LSP: validateDwsim, getDwsimDocumentSymbols, getDwsimHover, and actions work", async () => {
  assert.equal(validateDwsim(VALID_DWSIM_FLOWSHEET).length, 0);

  const symbols = getDwsimDocumentSymbols(VALID_DWSIM_FLOWSHEET);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.equal(root.name, "WaterHeaterTrain");
  assert.ok(root.children && root.children.length >= 5);
  assert.ok(root.children.some((c) => c.name === "SteamTables"));
  assert.ok(root.children.some((c) => c.name === "ColdWaterFeed"));
  assert.ok(root.children.some((c) => c.name === "PreHeater"));

  const lines = VALID_DWSIM_FLOWSHEET.split("\n");
  const hxLine = lines.findIndex((l) => l.includes("<Name>HX-101</Name>"));
  assert.ok(hxLine >= 0);
  const hover = getDwsimHover(VALID_DWSIM_FLOWSHEET, { line: hxLine, character: 10 });
  assert.ok(hover);
  assert.ok(hover.contents.value.includes("PreHeater"));
  assert.ok(hover.contents.value.includes("Heater"));

  const daeSummary = (await executeDwsimAction("dwsim_to_dae", VALID_DWSIM_FLOWSHEET)) as {
    modelName: string;
    variableCount: number;
    equationCount: number;
  };
  assert.equal(daeSummary.modelName, "WaterHeaterTrain");
  assert.equal(daeSummary.variableCount, daeSummary.equationCount);
  assert.ok(daeSummary.variableCount >= 10);
});
