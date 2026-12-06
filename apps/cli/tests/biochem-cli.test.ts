// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { BiochemCommand, runBiochemAction } from "../src/commands/biochem.js";

describe("msx biochem CLI command & runBiochemAction", () => {
  let tmpDir = "";

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-biochem-cli-"));
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("1. balance: verifies atom/charge balances and analyzes stoichiometry from inline JSON and JSON file", () => {
    const balancedPayload = {
      reactions: [
        { name: "Combustion", reactants: { CH4: 1, O2: 2 }, products: { CO2: 1, H2O: 2 } },
        { name: "Redox", reactants: { "MnO4-": 1, "Fe^2+": 5, "H+": 8 }, products: { "Mn^2+": 1, "Fe^3+": 5, H2O: 4 } },
      ],
      matrix: [
        [-1, 1, 1],
        [-1, 1, 0],
        [1, -1, -1],
        [0, 0, 1],
      ],
    };

    const okRes = runBiochemAction("balance", JSON.stringify(balancedPayload), { json: true });
    assert.equal(okRes.action, "balance");
    assert.equal(okRes.passed, true);
    assert.equal(okRes.exitCode, 0);
    const okData = JSON.parse(okRes.text) as {
      passed: boolean;
      balance: { balanced: boolean; results: unknown[] };
      stoichiometry: { rank: number; conservedMoieties: number[][]; steadyStateFluxModes: number[][] };
    };
    assert.equal(okData.balance.balanced, true);
    assert.equal(okData.balance.results.length, 2);
    assert.equal(okData.stoichiometry.rank, 2);
    assert.equal(okData.stoichiometry.conservedMoieties.length, 2);
    assert.equal(okData.stoichiometry.steadyStateFluxModes.length, 1);

    const badPath = path.join(tmpDir, "imbalanced.json");
    fs.writeFileSync(
      badPath,
      JSON.stringify({
        reactions: [{ name: "BadCharge", reactants: { "Fe^2+": 1 }, products: { "Fe^3+": 1 } }],
      }),
      "utf-8",
    );
    const badRes = runBiochemAction("balance", badPath);
    assert.equal(badRes.passed, false);
    assert.equal(badRes.exitCode, 1);
    assert.ok(badRes.text.includes("[FAIL]"));
  });

  it("2. flash: solves isothermal PT flash from JSON input", () => {
    const flashInput = {
      components: [
        { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251 },
        { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301 },
      ],
      feedZ: [0.5, 0.5],
      T: 350,
      P: 2.2e5,
      model: "PR",
    };

    const flashPath = path.join(tmpDir, "flash.json");
    fs.writeFileSync(flashPath, JSON.stringify(flashInput), "utf-8");

    const res = runBiochemAction("flash", flashPath, { json: true });
    assert.equal(res.action, "flash");
    assert.equal(res.passed, true);
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.text) as {
      phase: string;
      vaporFraction: number;
      converged: boolean;
      x: number[];
      y: number[];
    };
    assert.equal(parsed.converged, true);
    assert.equal(parsed.phase, "two-phase");
    assert.ok(parsed.vaporFraction > 0.05 && parsed.vaporFraction < 0.95);
    assert.ok(parsed.y[0]! > parsed.x[0]!);
  });

  it("3. props: estimates Joback critical & ideal-gas properties from SMILES", () => {
    const ethanolRes = runBiochemAction("props", "CCO", { json: true });
    assert.equal(ethanolRes.action, "props");
    assert.equal(ethanolRes.passed, true);
    assert.equal(ethanolRes.exitCode, 0);
    const data = JSON.parse(ethanolRes.text) as {
      Tb: number;
      Tc: number;
      Pc: number;
      omega: number;
      groups: Record<string, number>;
    };
    assert.equal(data.groups["-CH3"], 1);
    assert.equal(data.groups["-CH2-"], 1);
    assert.equal(data.groups["-OH(alcohol)"], 1);
    assert.ok(data.Tb > 300 && data.Tc > data.Tb && data.Pc > 1e5);

    const benzeneRes = runBiochemAction("props", "c1ccccc1");
    assert.equal(benzeneRes.exitCode, 0);
    assert.ok(benzeneRes.text.includes("Tb"));
    assert.ok(benzeneRes.text.includes("Tc"));
  });

  it("4. dfba: runs fed-batch dynamic FBA simulation", () => {
    const dfbaInput = {
      stoichiometry: [
        [-1, -2, -1],
        [0, 1, -1],
      ],
      lowerBounds: [-10, 0, 0],
      upperBounds: [0, 5, 10],
      objective: [0, 1, 0],
      biomassFluxIndex: 1,
      initialBiomass: 0.5,
      initialVolume: 1.0,
      feedRate: 0.05,
      metabolites: [
        {
          name: "glucose",
          exchangeFluxIndex: 0,
          initialConcentration: 10.0,
          feedConcentration: 20.0,
          vmax: 3.0,
          km: 0.5,
          isSubstrate: true,
        },
        {
          name: "ethanol",
          exchangeFluxIndex: 2,
          initialConcentration: 0.0,
          isSubstrate: false,
        },
      ],
      tEnd: 2.0,
      dt: 0.2,
    };

    const res = runBiochemAction("dfba", JSON.stringify(dfbaInput), { json: true });
    assert.equal(res.action, "dfba");
    assert.equal(res.passed, true);
    assert.equal(res.exitCode, 0);
    const data = JSON.parse(res.text) as {
      times: number[];
      volume: number[];
      biomass: number[];
      metabolites: Record<string, number[]>;
      feasibleSteps: number;
    };
    assert.equal(data.times.length, 11);
    assert.equal(data.feasibleSteps, 10);
    assert.ok(Math.abs(data.volume[data.volume.length - 1]! - 1.1) < 1e-9);
    assert.ok(data.biomass[data.biomass.length - 1]! > 0.5);
    assert.ok((data.metabolites["ethanol"]?.at(-1) ?? 0) > 0);
  });

  it("5. omex: validates valid and invalid COMBINE .omex manifest XML", () => {
    const validManifest = `<?xml version="1.0" encoding="UTF-8"?>
<omexManifest xmlns="http://identifiers.org/combine.specifications/omex-manifest">
  <content location="." format="https://identifiers.org/combine.specifications/omex"/>
  <content location="./model.sbml" format="https://identifiers.org/combine.specifications/sbml" master="true"/>
  <content location="./sim.sedml" format="https://identifiers.org/combine.specifications/sed-ml" master="false"/>
</omexManifest>`;
    const manifestPath = path.join(tmpDir, "manifest.xml");
    fs.writeFileSync(manifestPath, validManifest, "utf-8");

    const okRes = runBiochemAction("omex", manifestPath);
    assert.equal(okRes.action, "omex");
    assert.equal(okRes.passed, true);
    assert.equal(okRes.exitCode, 0);
    assert.ok(okRes.text.includes("[PASS]"));

    const invalidManifest = `<?xml version="1.0" encoding="UTF-8"?>
<omexManifest xmlns="http://identifiers.org/combine.specifications/omex-manifest">
  <content location="./model.sbml" format="not-a-valid-uri" master="false"/>
</omexManifest>`;
    const badRes = runBiochemAction("omex", invalidManifest, { json: true });
    assert.equal(badRes.passed, false);
    assert.equal(badRes.exitCode, 1);
    const badData = JSON.parse(badRes.text) as {
      valid: boolean;
      issues: Array<{ code: string }>;
    };
    assert.equal(badData.valid, false);
    const codes = new Set(badData.issues.map((i) => i.code));
    assert.ok(codes.has("OMEX_INVALID_FORMAT_URI"));
    assert.ok(codes.has("OMEX_NO_MASTER_ENTRY"));
  });

  it("6. petab: parses and validates PEtab problems (directory and broken inline JSON)", () => {
    const petabDir = path.join(tmpDir, "petab_case");
    fs.mkdirSync(petabDir, { recursive: true });
    fs.writeFileSync(
      path.join(petabDir, "problem.yaml"),
      [
        "format_version: 1",
        "parameter_file: parameters.tsv",
        "sbml_files: [model.xml]",
        "condition_files: [conditions.tsv]",
        "observable_files: [observables.tsv]",
        "measurement_files: [measurements.tsv]",
      ].join("\n"),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(petabDir, "parameters.tsv"),
      [
        "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate",
        "k_cat\tlog10\t0.001\t100.0\t1.5\t1",
      ].join("\n"),
      "utf-8",
    );
    fs.writeFileSync(path.join(petabDir, "conditions.tsv"), "conditionId\tS0\ncond_1\t1.0", "utf-8");
    fs.writeFileSync(
      path.join(petabDir, "observables.tsv"),
      "observableId\tobservableFormula\tnoiseFormula\nobs_P\tP\t0.05",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(petabDir, "measurements.tsv"),
      "observableId\tsimulationConditionId\ttime\tmeasurement\nobs_P\tcond_1\t1.0\t2.5",
      "utf-8",
    );

    const okRes = runBiochemAction("petab", petabDir);
    assert.equal(okRes.action, "petab");
    assert.equal(okRes.passed, true);
    assert.equal(okRes.exitCode, 0);
    assert.ok(okRes.text.includes("[PASS]"));

    const brokenPetab = {
      parametersTsv:
        "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate\nk_bad\tlog\t0\t10\t1\t1",
      conditionsTsv: "conditionId\ncond_1",
      observablesTsv: "observableId\tobservableFormula\tnoiseFormula\nobs_1\tA\t0.1",
      measurementsTsv: "observableId\tsimulationConditionId\ttime\tmeasurement\nobs_missing\tcond_1\t1.0\t2.0",
    };
    const badRes = runBiochemAction("petab", JSON.stringify(brokenPetab), { json: true });
    assert.equal(badRes.passed, false);
    assert.equal(badRes.exitCode, 1);
    const badData = JSON.parse(badRes.text) as { valid: boolean; issues: Array<{ code: string }> };
    assert.equal(badData.valid, false);
    assert.ok(badData.issues.some((i) => i.code === "PETAB_LOG_SCALE_NONPOSITIVE_BOUND"));
    assert.ok(badData.issues.some((i) => i.code === "PETAB_UNKNOWN_OBSERVABLE_REF"));
  });

  it("7. dexpi: parses DEXPI P&ID XML and optionally renders SVG", () => {
    const dexpiXml = `<?xml version="1.0" encoding="UTF-8"?>
<PlantModel>
  <PlantInformation SchemaVersion="4.0.1" OriginatingSystem="ModelScript"/>
  <Equipment ID="EQ-P101" TagName="P-101" ComponentClass="CentrifugalPump">
    <Nozzle ID="N3" TagName="Discharge" ComponentClass="Nozzle"/>
  </Equipment>
  <Equipment ID="EQ-R101" TagName="R-101" ComponentClass="Bioreactor">
    <Nozzle ID="N1" TagName="Feed" ComponentClass="Nozzle" NominalDiameter="DN50"/>
  </Equipment>
  <PipingNetworkSystem ID="SYS-100" ComponentClass="PipingNetworkSystem">
    <PipingNetworkSegment ID="SEG-1001" TagName="100-P-01" ComponentClass="PipingNetworkSegment">
      <Connection FromID="EQ-P101" ToID="EQ-R101" FromNode="N3" ToNode="N1"/>
    </PipingNetworkSegment>
  </PipingNetworkSystem>
  <ProcessInstrumentationFunction ID="PIF-TIC101" TagName="TIC-101" ComponentClass="ProcessInstrumentationFunction" ProcessVariable="Temperature">
    <Association Type="measures" ItemID="EQ-R101"/>
  </ProcessInstrumentationFunction>
</PlantModel>`;

    const dexpiPath = path.join(tmpDir, "plant.dexpi.xml");
    fs.writeFileSync(dexpiPath, dexpiXml, "utf-8");

    const parseOnly = runBiochemAction("dexpi", dexpiPath, { json: true });
    assert.equal(parseOnly.action, "dexpi");
    assert.equal(parseOnly.passed, true);
    assert.equal(parseOnly.exitCode, 0);
    const parsedData = JSON.parse(parseOnly.text) as {
      pid: { equipment: unknown[]; pipingNetworkSegments: unknown[]; instrumentationFunctions: unknown[] };
      diagram?: unknown;
    };
    assert.equal(parsedData.pid.equipment.length, 2);
    assert.equal(parsedData.pid.pipingNetworkSegments.length, 1);
    assert.equal(parsedData.pid.instrumentationFunctions.length, 1);
    assert.equal(parsedData.diagram, undefined);

    const svgOutPath = path.join(tmpDir, "pid.svg");
    const svgRes = runBiochemAction("dexpi", dexpiPath, { svg: svgOutPath, theme: "light" });
    assert.equal(svgRes.passed, true);
    assert.equal(svgRes.exitCode, 0);
    assert.equal(fs.existsSync(svgOutPath), true);
    const svgContent = fs.readFileSync(svgOutPath, "utf-8");
    assert.ok(svgContent.startsWith("<svg"));
    assert.ok(svgContent.includes('data-kind="Reactor"'));
    assert.ok(svgContent.includes('data-kind="Pump"'));
    assert.ok(svgContent.includes('data-kind="InstrumentBubble"'));
  });

  it("8. batch: parses and validates valid and invalid ISA-88 BatchML XML recipes", () => {
    const validBatchXml = `<?xml version="1.0" encoding="UTF-8"?>
<BatchInformation xmlns="http://www.mesa.org/xml/B2MML">
  <MasterRecipe>
    <ID>REC-MAB-001</ID>
    <Version>1.0</Version>
    <EquipmentRequirement>
      <ID>REQ-BIO</ID>
      <EquipmentClassID>BioreactorClass</EquipmentClassID>
    </EquipmentRequirement>
    <UnitProcedure ID="UP-1" Name="Fermentation" EquipmentClassID="BioreactorClass" isStart="true">
      <Operation ID="OP-1" Name="Inoculate" EquipmentClassID="BioreactorClass" isStart="true">
        <Phase ID="PH-1" Name="TransferSeed" isStart="true"/>
        <Phase ID="PH-2" Name="FedBatchGrow"/>
        <Transition ID="TR-PH-1" FromID="PH-1" ToID="PH-2" Condition="OD600 >= 2.0"/>
      </Operation>
    </UnitProcedure>
  </MasterRecipe>
</BatchInformation>`;

    const batchPath = path.join(tmpDir, "recipe.batchml.xml");
    fs.writeFileSync(batchPath, validBatchXml, "utf-8");

    const okRes = runBiochemAction("batch", batchPath);
    assert.equal(okRes.action, "batch");
    assert.equal(okRes.passed, true);
    assert.equal(okRes.exitCode, 0);
    assert.ok(okRes.text.includes("[PASS]"));
    assert.ok(okRes.text.includes("REC-MAB-001"));

    const invalidBatchXml = `<MasterRecipe ID="REC-BROKEN">
  <EquipmentRequirement ID="REQ-1" EquipmentClassID="ReactorClass"/>
  <UnitProcedure ID="UP-1" EquipmentClassID="ReactorClass" isStart="true">
    <Operation ID="OP-1" isStart="true">
      <Phase ID="PH-1" isStart="true"/>
      <Phase ID="PH-ORPHAN"/>
    </Operation>
  </UnitProcedure>
</MasterRecipe>`;
    const badRes = runBiochemAction("batch", invalidBatchXml, { json: true });
    assert.equal(badRes.passed, false);
    assert.equal(badRes.exitCode, 1);
    const badData = JSON.parse(badRes.text) as { valid: boolean; issues: Array<{ code: string }> };
    assert.equal(badData.valid, false);
    assert.ok(badData.issues.some((i) => i.code === "BATCH_UNREACHABLE_STEP"));
  });

  it("exposes BiochemCommand metadata", () => {
    assert.equal(BiochemCommand.command, "biochem <action> [target]");
    assert.equal(typeof BiochemCommand.builder, "function");
    assert.equal(typeof BiochemCommand.handler, "function");
  });
});
