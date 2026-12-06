// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CAPE_OPEN_CATEGORY_IDS,
  COMBINE_FORMATS,
  biochem,
  createCapeOpenPropertyPackageAdapter,
  createOmexBundle,
  exportCapeOpenMetadataXml,
  exportDexpiPid,
  generateOmexManifestXml,
  packOmexArchive,
  parseBatchMlRecipe,
  parseDexpiPid,
  parseOmexManifestXml,
  parsePetabProblem,
  parsePetabTsv,
  serializePetabTsv,
  unpackOmexArchive,
  validateBatchRecipe,
  validateOmexBundle,
  validatePetabProblem,
  type CapeOpenMaterialObject,
  type CapeOpenUnitOperation,
  type DexpiPidModel,
} from "../src/index.js";

describe("Biochem & Process Exchange Standards (Workstream B)", () => {
  describe("COMBINE / OMEX Archive & Manifest", () => {
    it("exposes official identifiers.org COMBINE format URIs", () => {
      assert.match(COMBINE_FORMATS.SBML, /identifiers\.org\/combine\.specifications\/sbml$/);
      assert.match(COMBINE_FORMATS.CELLML, /identifiers\.org\/combine\.specifications\/cellml$/);
      assert.match(COMBINE_FORMATS.SED_ML, /identifiers\.org\/combine\.specifications\/sed-ml$/);
      assert.match(COMBINE_FORMATS.SBOL, /identifiers\.org\/combine\.specifications\/sbol$/);
      assert.match(COMBINE_FORMATS.PETAB, /identifiers\.org\/combine\.specifications\/petab$/);
      assert.match(COMBINE_FORMATS.OMEX, /identifiers\.org\/combine\.specifications\/omex$/);
      assert.equal(biochem.COMBINE_FORMATS.SBML, COMBINE_FORMATS.SBML);
    });

    it("round-trips COMBINE manifest.xml with location, format, and master attributes", () => {
      const entries = [
        { location: ".", format: COMBINE_FORMATS.OMEX },
        { location: "./model.sbml", format: COMBINE_FORMATS.SBML, master: true },
        { location: "./experiment.sedml", format: COMBINE_FORMATS.SED_ML, master: false },
        { location: "./petab.yaml", format: COMBINE_FORMATS.PETAB },
      ];

      const xml = generateOmexManifestXml(entries);
      assert.ok(xml.includes("<omexManifest"));
      assert.ok(xml.includes('master="true"'));
      assert.ok(xml.includes('master="false"'));

      const parsed = parseOmexManifestXml(xml);
      assert.deepEqual(parsed, entries);
    });

    it("creates, validates, and packs/unpacks an in-memory .omex bundle", () => {
      const bundle = createOmexBundle([
        { location: ".", format: COMBINE_FORMATS.OMEX },
        {
          location: "./model.sbml",
          format: COMBINE_FORMATS.SBML,
          master: true,
          content: '<?xml version="1.0"?><sbml level="3" version="2"><model id="Glycolysis"/></sbml>',
        },
        {
          location: "./sim.sedml",
          format: COMBINE_FORMATS.SED_ML,
          master: false,
          content: '<?xml version="1.0"?><sedML level="1" version="4"/>',
        },
      ]);

      const validRes = validateOmexBundle(bundle);
      assert.equal(validRes.valid, true, JSON.stringify(validRes.issues));

      const zipped = packOmexArchive(bundle);
      const unpacked = unpackOmexArchive(zipped);
      assert.equal(unpacked.manifest.length, 3);
      assert.equal(validateOmexBundle(unpacked).valid, true);
    });

    it("rejects bundles missing manifest, invalid format URIs, or empty/missing master entry", () => {
      const noMaster = createOmexBundle([
        { location: "./model.sbml", format: COMBINE_FORMATS.SBML, master: false, content: "<sbml/>" },
      ]);
      const noMasterRes = validateOmexBundle(noMaster);
      assert.equal(noMasterRes.valid, false);
      assert.ok(noMasterRes.issues.some((i) => i.code === "OMEX_NO_MASTER_ENTRY"));

      const badFormatAndEmptyMaster = createOmexBundle([
        { location: "./model.sbml", format: "not-a-valid-uri", master: true, content: "   " },
      ]);
      const badRes = validateOmexBundle(badFormatAndEmptyMaster);
      assert.equal(badRes.valid, false);
      assert.ok(badRes.issues.some((i) => i.code === "OMEX_INVALID_FORMAT_URI"));
      assert.ok(badRes.issues.some((i) => i.code === "OMEX_EMPTY_MASTER_CONTENT"));

      const missingManifestRes = validateOmexBundle({
        manifest: [],
        manifestXml: "",
        files: {},
      });
      assert.equal(missingManifestRes.valid, false);
      assert.ok(missingManifestRes.issues.some((i) => i.code === "OMEX_MISSING_MANIFEST"));
    });
  });

  describe("PEtab Parameter Estimation Tables", () => {
    const validFiles = {
      yaml: [
        "format_version: 1",
        "parameter_file: parameters.tsv",
        "sbml_files: [model.xml]",
        "condition_files:",
        "  - conditions.tsv",
        "observable_files: [observables.tsv]",
        "measurement_files: [measurements.tsv]",
      ].join("\n"),
      parametersTsv: [
        "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate",
        "k_cat\tlog10\t0.001\t100.0\t1.5\t1",
        "k_deg\tlin\t0.0\t10.0\t0.25\t1",
      ].join("\n"),
      conditionsTsv: [
        "conditionId\tconditionName\tS0",
        "cond_low\tLow Substrate\t1.0",
        "cond_high\tHigh Substrate\t10.0",
      ].join("\n"),
      observablesTsv: [
        "observableId\tobservableFormula\tobservableTransformation\tnoiseFormula\tnoiseDistribution",
        "obs_P\tP\tlin\t0.05\tnormal",
      ].join("\n"),
      measurementsTsv: [
        "observableId\tsimulationConditionId\tpreequilibrationConditionId\ttime\tmeasurement",
        "obs_P\tcond_low\t\t0\t0.0",
        "obs_P\tcond_high\tcond_low\t12.5\t4.2",
      ].join("\n"),
    };

    it("round-trips TSV rows through parsePetabTsv and serializePetabTsv", () => {
      const columns = ["parameterId", "parameterScale", "lowerBound", "upperBound", "nominalValue", "estimate"];
      const rows = parsePetabTsv(validFiles.parametersTsv);
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.["parameterId"], "k_cat");
      assert.equal(rows[1]?.["nominalValue"], "0.25");

      const reserialized = serializePetabTsv(rows, columns);
      assert.equal(reserialized, validFiles.parametersTsv);
    });

    it("parses and validates a consistent PEtab problem", () => {
      const problem = parsePetabProblem(validFiles);
      assert.equal(problem.yaml?.formatVersion, "1");
      assert.deepEqual(problem.yaml?.conditionFiles, ["conditions.tsv"]);
      assert.equal(problem.conditions[1]?.overrides["S0"], "10.0");

      const validation = validatePetabProblem(problem);
      assert.equal(validation.valid, true, JSON.stringify(validation.issues));
    });

    it("detects missing observable/condition references and invalid parameter bounds/scales", () => {
      const broken = parsePetabProblem({
        parametersTsv: [
          "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate",
          "k_bad_log\tlog\t0\t10\t1\t1",
          "k_inverted\tlin\t10\t2\t5\t1",
          "k_oob\tlin\t0\t5\t9\t1",
        ].join("\n"),
        conditionsTsv: "conditionId\ncond_1",
        observablesTsv: "observableId\tobservableFormula\tnoiseFormula\nobs_1\tA\t0.1",
        measurementsTsv: [
          "observableId\tsimulationConditionId\tpreequilibrationConditionId\ttime\tmeasurement",
          "obs_missing\tcond_1\t\t1.0\t2.0",
          "obs_1\tcond_missing\tcond_preeq_missing\t2.0\t3.0",
        ].join("\n"),
      });

      const res = validatePetabProblem(broken);
      assert.equal(res.valid, false);
      const codes = new Set(res.issues.map((i) => i.code));
      assert.ok(codes.has("PETAB_LOG_SCALE_NONPOSITIVE_BOUND"));
      assert.ok(codes.has("PETAB_BOUNDS_INVERTED"));
      assert.ok(codes.has("PETAB_NOMINAL_OUT_OF_BOUNDS"));
      assert.ok(codes.has("PETAB_UNKNOWN_OBSERVABLE_REF"));
      assert.ok(codes.has("PETAB_UNKNOWN_CONDITION_REF"));
      assert.ok(codes.has("PETAB_UNKNOWN_PREEQ_CONDITION_REF"));
    });
  });

  describe("CAPE-OPEN 1.1/1.2 Property Package & PMC Registration", () => {
    it("adapts a thermo/flash evaluator into CAPE-OPEN semantics and exports PMC XML", () => {
      const pkg = createCapeOpenPropertyPackageAdapter({
        metadata: {
          name: "BiochemPengRobinson",
          description: "Bioprocess Thermo Property Package",
          capeVersion: "1.2",
          componentVersion: "2.1.0",
          clsid: "12345678-1234-5678-9abc-def012345678",
          progId: "ModelScript.BiochemThermo.1",
          vendor: "ModelScript",
        },
        compounds: [
          { id: "water", name: "Water", formula: "H2O", molecularWeight: 18.015, boilingPoint: 373.15 },
          { id: "ethanol", name: "Ethanol", formula: "C2H6O", molecularWeight: 46.069, boilingPoint: 351.44 },
        ],
        evaluateSinglePhaseProp(props, phaseLabel, material) {
          const out: Record<string, number[]> = {};
          for (const prop of props) {
            if (prop === "density") {
              out[prop] = [phaseLabel === "Liquid" ? 920.5 : 1.15];
            } else if (prop === "enthalpy") {
              out[prop] = [4184 * (material.temperature - 298.15)];
            } else {
              out[prop] = [0];
            }
          }
          return out;
        },
        evaluateEquilibrium(spec, material) {
          const t = spec.temperature ?? material.temperature;
          const p = spec.pressure ?? material.pressure;
          const vf = t > 360 ? 0.65 : 0.0;
          return {
            converged: true,
            temperature: t,
            pressure: p,
            vaporFraction: vf,
            phases: {
              Vapor: { phaseLabel: "Vapor", phaseFraction: vf, composition: { water: 0.4, ethanol: 0.6 } },
              Liquid: { phaseLabel: "Liquid", phaseFraction: 1 - vf, composition: { water: 0.85, ethanol: 0.15 } },
            },
          };
        },
      });

      assert.equal(pkg.getCompoundList().length, 2);
      assert.deepEqual(pkg.getPhaseList(), ["Vapor", "Liquid"]);

      const stream: CapeOpenMaterialObject = {
        id: "FeedStream",
        compounds: ["water", "ethanol"],
        temperature: 365,
        pressure: 101325,
        composition: { water: 0.7, ethanol: 0.3 },
        basis: "mole",
      };

      const props = pkg.calcSinglePhaseProp(["density", "enthalpy"], "Liquid", stream);
      assert.deepEqual(props["density"], [920.5]);
      assert.ok((props["enthalpy"]?.[0] ?? 0) > 0);

      const flash = pkg.calcEquilibrium({ flashType: "TP", temperature: 365, pressure: 101325 }, stream);
      assert.equal(flash.converged, true);
      assert.equal(flash.vaporFraction, 0.65);
      assert.equal(flash.phases["Vapor"]?.composition["ethanol"], 0.6);

      assert.throws(() => pkg.calcSinglePhaseProp(["density"], "Solid", stream), /unknown phase/i);

      const unitOp: CapeOpenUnitOperation = {
        metadata: {
          name: "FermenterUnit",
          categories: [CAPE_OPEN_CATEGORY_IDS.UNIT_OPERATION],
        },
        ports: [{ name: "Feed", direction: "inlet", portType: "material", connectedObject: stream }],
        parameters: [{ name: "Volume", value: 5.0, unit: "m3", mode: "input" }],
        validate: () => ({ valid: true, message: "OK" }),
        calculate: () => {},
      };
      assert.equal(unitOp.validate().valid, true);

      const regXml = exportCapeOpenMetadataXml(pkg.metadata);
      assert.ok(regXml.includes('<CapeOpenRegistration capeVersion="1.2">'));
      assert.ok(regXml.includes("<Name>BiochemPengRobinson</Name>"));
      assert.ok(regXml.includes("<CLSID>12345678-1234-5678-9abc-def012345678</CLSID>"));
      assert.ok(regXml.includes(CAPE_OPEN_CATEGORY_IDS.THERMO_PROPERTY_PACKAGE));
    });
  });

  describe("DEXPI / Proteus XML P&ID & ISA-88 / BatchML", () => {
    it("round-trips a DEXPI / Proteus XML P&ID model", () => {
      const pid: DexpiPidModel = {
        schemaVersion: "4.0.1",
        originatingSystem: "ModelScript",
        equipment: [
          {
            id: "EQ-R101",
            tagName: "R-101",
            componentClass: "Bioreactor",
            componentClassUri: "http://data.posccaesar.org/rdl/RDS415214",
            attributes: { DesignPressure: "3.5 bar", Material: "SS316L" },
            nozzles: [
              { id: "N1", tagName: "N1", componentClass: "Nozzle", nominalDiameter: "DN50" },
              { id: "N2", tagName: "N2", componentClass: "Nozzle", nominalDiameter: "DN80" },
            ],
          },
          {
            id: "EQ-P101",
            tagName: "P-101",
            componentClass: "CentrifugalPump",
            nozzles: [{ id: "N3", tagName: "Discharge", componentClass: "Nozzle" }],
          },
        ],
        pipingNetworkSegments: [
          {
            id: "SEG-1001",
            tagName: "100-P-01",
            componentClass: "PipingNetworkSegment",
            systemId: "SYS-100",
            fromId: "EQ-P101",
            fromNode: "N3",
            toId: "EQ-R101",
            toNode: "N1",
          },
        ],
        instrumentationFunctions: [
          {
            id: "PIF-TIC101",
            tagName: "TIC-101",
            componentClass: "ProcessInstrumentationFunction",
            processVariable: "Temperature",
            targetId: "EQ-R101",
          },
        ],
      };

      const xml = exportDexpiPid(pid);
      assert.ok(xml.includes("<PlantModel>"));
      assert.ok(xml.includes('TagName="R-101"'));
      assert.ok(xml.includes("<Nozzle "));
      assert.ok(xml.includes("<PipingNetworkSegment "));
      assert.ok(xml.includes("<ProcessInstrumentationFunction "));

      const parsed = parseDexpiPid(xml);
      assert.deepEqual(parsed, pid);
    });

    it("parses and validates an ISA-88 / BatchML Master Recipe", () => {
      const batchXml = `<?xml version="1.0" encoding="UTF-8"?>
<BatchInformation xmlns="http://www.mesa.org/xml/B2MML">
  <MasterRecipe>
    <ID>REC-MAB-001</ID>
    <Version>1.0</Version>
    <Description>Fed-Batch Monoclonal Antibody Fermentation</Description>
    <EquipmentRequirement>
      <ID>REQ-BIO</ID>
      <EquipmentClassID>BioreactorClass</EquipmentClassID>
    </EquipmentRequirement>
    <EquipmentRequirement>
      <ID>REQ-CIP</ID>
      <EquipmentClassID>CleanInPlaceSkid</EquipmentClassID>
    </EquipmentRequirement>
    <UnitProcedure ID="UP-1" Name="Preparation" EquipmentClassID="CleanInPlaceSkid" isStart="true">
      <Operation ID="OP-1" Name="Sterilize" EquipmentClassID="CleanInPlaceSkid" isStart="true">
        <Phase ID="PH-1" Name="HeatUp" isStart="true"/>
        <Phase ID="PH-2" Name="HoldTemp"/>
        <Transition ID="TR-PH-1" FromID="PH-1" ToID="PH-2" Condition="T >= 121C"/>
      </Operation>
    </UnitProcedure>
    <UnitProcedure ID="UP-2" Name="Fermentation" EquipmentClassID="BioreactorClass">
      <Operation ID="OP-2" Name="Inoculate" EquipmentClassID="BioreactorClass" isStart="true">
        <Phase ID="PH-3" Name="TransferSeed" isStart="true"/>
      </Operation>
      <Operation ID="OP-3" Name="FedBatchGrow" EquipmentClassID="BioreactorClass">
        <Phase ID="PH-4" Name="FeedGlucose" isStart="true"/>
      </Operation>
      <Transition ID="TR-OP-1" FromID="OP-2" ToID="OP-3" Condition="OD600 >= 2.0"/>
    </UnitProcedure>
    <Transition ID="TR-UP-1" FromID="UP-1" ToID="UP-2" Condition="SIP_Complete == true"/>
  </MasterRecipe>
</BatchInformation>`;

      const recipe = parseBatchMlRecipe(batchXml);
      assert.equal(recipe.id, "REC-MAB-001");
      assert.equal(recipe.unitProcedures.length, 2);
      assert.equal(recipe.unitProcedures[0]?.operations[0]?.phases.length, 2);

      const res = validateBatchRecipe(recipe);
      assert.equal(res.valid, true, JSON.stringify(res.issues));
    });

    it("catches unreachable steps, duplicate IDs, and invalid equipment class references in BatchML recipes", () => {
      const invalidXml = `
<MasterRecipe ID="REC-BROKEN">
  <EquipmentRequirement ID="REQ-1" EquipmentClassID="ReactorClass"/>
  <UnitProcedure ID="UP-1" EquipmentClassID="ReactorClass" isStart="true">
    <Operation ID="OP-1" isStart="true">
      <Phase ID="PH-1" isStart="true"/>
      <Phase ID="PH-ORPHAN"/>
    </Operation>
  </UnitProcedure>
  <UnitProcedure ID="UP-1" EquipmentClassID="UnknownMixerClass">
    <Operation ID="OP-2"/>
  </UnitProcedure>
</MasterRecipe>`;

      const recipe = parseBatchMlRecipe(invalidXml);
      const res = validateBatchRecipe(recipe);
      assert.equal(res.valid, false);
      const codes = new Set(res.issues.map((i) => i.code));
      assert.ok(codes.has("BATCH_DUPLICATE_STEP_ID"));
      assert.ok(codes.has("BATCH_UNREACHABLE_STEP"));
      assert.ok(codes.has("BATCH_UNKNOWN_EQUIPMENT_CLASS"));
    });
  });
});
