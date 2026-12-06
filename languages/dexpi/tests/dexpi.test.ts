// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  DexpiErrorCode,
  dexpiLanguage,
  executeDexpiAction,
  getDexpiDocumentSymbols,
  getDexpiHover,
  lintDexpi,
  lowerDexpiToDae,
  parseDexpi,
  validateDexpi,
} from "../src/index.js";

const VALID_DEXPI_PID = `<?xml version="1.0" encoding="UTF-8"?>
<PlantModel ID="Plant_Unit_100" Name="ReactorFeedUnit">
  <PlantInformation Application="ModelScriptDEXPI" SchemaVersion="1.3" Discipline="Process"/>
  <Equipment ID="EQ_P101" TagName="P-101" ComponentClass="CentrifugalPump" ComponentClassURI="http://data.posccaesar.org/rdl/RDS416834">
    <GenericAttributes Number="2">
      <GenericAttribute Name="DesignPressure" Value="6.5" Units="bar"/>
      <GenericAttribute Name="DesignTemperature" Value="85" Units="degC"/>
    </GenericAttributes>
    <Nozzle ID="NZ_P101_S" TagName="N1" ComponentClass="Nozzle"/>
    <Nozzle ID="NZ_P101_D" TagName="N2" ComponentClass="Nozzle"/>
  </Equipment>
  <Equipment ID="EQ_R101" TagName="R-101" ComponentClass="ChemicalReactor">
    <GenericAttributes Number="2">
      <GenericAttribute Name="DesignPressure" Value="4.0" Units="bar"/>
      <GenericAttribute Name="Volume" Value="12.5" Units="m3"/>
    </GenericAttributes>
    <Nozzle ID="NZ_R101_IN" TagName="N3" ComponentClass="Nozzle"/>
  </Equipment>
  <PipingNetworkSystem ID="PNS_100" TagName="100-P-001" ComponentClass="PipingNetworkSystem" FluidCode="ProcessWater">
    <PipingNetworkSegment ID="SEG_100_1" TagName="100-P-001-A" ComponentClass="PipingNetworkSegment">
      <GenericAttributes Number="2">
        <GenericAttribute Name="NominalDiameter" Value="80" Units="mm"/>
        <GenericAttribute Name="DesignFlow" Value="25.0" Units="m3/h"/>
      </GenericAttributes>
      <Connection FromID="NZ_P101_D" ToID="NZ_R101_IN"/>
    </PipingNetworkSegment>
  </PipingNetworkSystem>
  <ProcessInstrument ID="PI_101" TagName="PT-101" ComponentClass="PressureTransmitter" MeasuredVariable="Pressure" ProcessEquipmentRef="EQ_R101"/>
</PlantModel>`;

test("DEXPI Parser: parses PlantModel, equipment, nozzles, piping segments, and instruments", () => {
  const doc = parseDexpi(VALID_DEXPI_PID, "reactor_feed.dexpi");
  const m = doc.model;

  assert.equal(m.hasPlantModelElement, true);
  assert.equal(m.id, "Plant_Unit_100");
  assert.equal(m.name, "ReactorFeedUnit");
  assert.equal(m.plantInfo.schemaVersion, "1.3");

  assert.equal(m.equipment.length, 2);
  const pump = m.equipment[0]!;
  assert.equal(pump.tagName, "P-101");
  assert.equal(pump.componentClass, "CentrifugalPump");
  assert.equal(pump.designPressureBar, 6.5);
  assert.equal(pump.nozzles.length, 2);

  const reactor = m.equipment[1]!;
  assert.equal(reactor.tagName, "R-101");
  assert.equal(reactor.volumeM3, 12.5);

  assert.equal(m.pipingSystems.length, 1);
  const sys = m.pipingSystems[0]!;
  assert.equal(sys.fluidCode, "ProcessWater");
  assert.equal(sys.segments.length, 1);
  const seg = sys.segments[0]!;
  assert.equal(seg.nominalDiameterMm, 80);
  assert.equal(seg.designFlowM3h, 25.0);
  assert.equal(seg.connection?.fromId, "NZ_P101_D");
  assert.equal(seg.connection?.toId, "NZ_R101_IN");

  assert.equal(m.instruments.length, 1);
  assert.equal(m.instruments[0]!.tagName, "PT-101");
  assert.equal(dexpiLanguage.name, "dexpi");
});

test("DEXPI Linter: returns 0 diagnostics on valid P&ID topology", () => {
  const doc = parseDexpi(VALID_DEXPI_PID);
  const diags = lintDexpi(doc);
  assert.equal(diags.length, 0);
});

test("DEXPI Linter: detects duplicate tags, dangling connections, and missing equipment class", () => {
  const flawed = `<?xml version="1.0" encoding="UTF-8"?>
<PlantModel ID="FlawedPlant">
  <Equipment ID="EQ_1" TagName="P-101" ComponentClass="Pump"/>
  <Equipment ID="EQ_2" TagName="P-101" ComponentClass=""/>
  <PipingNetworkSystem ID="PNS_1" TagName="LINE-1" ComponentClass="PipingNetworkSystem">
    <PipingNetworkSegment ID="SEG_1" TagName="LINE-1-A" ComponentClass="PipingNetworkSegment">
      <GenericAttributes>
        <GenericAttribute Name="NominalDiameter" Value="-50" Units="mm"/>
      </GenericAttributes>
      <Connection FromID="EQ_1" ToID="MISSING_NOZZLE"/>
    </PipingNetworkSegment>
    <PipingNetworkSegment ID="SEG_2" TagName="LINE-1-B" ComponentClass="PipingNetworkSegment">
      <Connection FromID="EQ_1"/>
    </PipingNetworkSegment>
  </PipingNetworkSystem>
</PlantModel>`;

  const doc = parseDexpi(flawed);
  const diags = lintDexpi(doc);

  assert.ok(diags.some((d) => d.code === DexpiErrorCode.DUPLICATE_TAG_NAME.code));
  assert.ok(diags.some((d) => d.code === DexpiErrorCode.MISSING_EQUIPMENT_CLASS.code));
  assert.ok(diags.some((d) => d.code === DexpiErrorCode.DANGLING_PIPING_CONNECTION.code));
  assert.ok(diags.some((d) => d.code === DexpiErrorCode.MISSING_CONNECTION_ENDPOINT.code));
  assert.ok(diags.some((d) => d.code === DexpiErrorCode.INVALID_NOMINAL_PARAMETER.code));
});

test("DEXPI Linter: reports missing PlantModel root element", () => {
  const doc = parseDexpi(`<?xml version="1.0"?><InvalidRoot/>`);
  const diags = lintDexpi(doc);
  assert.equal(diags.length, 1);
  assert.equal(diags[0]!.code, DexpiErrorCode.MISSING_PLANT_MODEL.code);
});

test("DEXPI DAE Lowering: lowers equipment pressure nodes and piping flow variables to DAEBuilder", () => {
  const doc = parseDexpi(VALID_DEXPI_PID);
  const dae = lowerDexpiToDae(doc);

  assert.notEqual(dae.lookupVariable("P_P_101"), -1);
  assert.notEqual(dae.lookupVariable("dP_P_101"), -1);
  assert.notEqual(dae.lookupVariable("P_R_101"), -1);
  assert.notEqual(dae.lookupVariable("V_R_101"), -1);
  assert.notEqual(dae.lookupVariable("Q_100_P_001_A"), -1);
  assert.notEqual(dae.lookupVariable("R_100_P_001_A"), -1);
  assert.notEqual(dae.lookupVariable("sensor_PT_101"), -1);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");
});

test("DEXPI LSP: validateDexpi, getDexpiDocumentSymbols, getDexpiHover, and actions work", async () => {
  assert.equal(validateDexpi(VALID_DEXPI_PID).length, 0);

  const symbols = getDexpiDocumentSymbols(VALID_DEXPI_PID);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.equal(root.name, "ReactorFeedUnit");
  assert.ok(root.children && root.children.length >= 4);
  assert.ok(root.children.some((c) => c.name === "P-101"));
  assert.ok(root.children.some((c) => c.name === "100-P-001"));
  assert.ok(root.children.some((c) => c.name === "PT-101"));

  const lines = VALID_DEXPI_PID.split("\n");
  const pumpLine = lines.findIndex((l) => l.includes('TagName="P-101"'));
  assert.ok(pumpLine >= 0);
  const hover = getDexpiHover(VALID_DEXPI_PID, { line: pumpLine, character: 10 });
  assert.ok(hover);
  assert.ok(hover.contents.value.includes("P-101"));
  assert.ok(hover.contents.value.includes("CentrifugalPump"));

  const daeSummary = (await executeDexpiAction("dexpi_to_dae", VALID_DEXPI_PID)) as {
    modelName: string;
    variableCount: number;
    equationCount: number;
  };
  assert.equal(daeSummary.modelName, "ReactorFeedUnit");
  assert.equal(daeSummary.variableCount, daeSummary.equationCount);
  assert.ok(daeSummary.variableCount >= 7);
});
