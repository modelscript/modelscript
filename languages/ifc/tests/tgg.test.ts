// SPDX-License-Identifier: AGPL-3.0-or-later

import { assertSemanticEnvelopeCompliance, type PolyglotNode } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import { createIfcTggTransformer, ifcPolyglotConfig, ifcTggPlan, ifcTggRules } from "../src/tgg/index.js";

const EXPECTED_RULE_TARGETS: Record<string, string> = {
  IfcSpaceToEnergyPlusZone: "energyplus",
  IfcWallBoundaryToEnergyPlusSurface: "energyplus",
  IfcWindowToEnergyPlusFenestration: "energyplus",
  IfcSpaceToModelicaThermalZone: "modelica",
  IfcDuctToModelicaFluidPipe: "modelica",
  IfcBuildingToModelicaModel: "modelica",
  IfcBuildingElementToSysmlPartDef: "sysml2",
  IfcSpaceToSysmlPartUsage: "sysml2",
  IfcDistributionSystemToSysmlSubsystem: "sysml2",
  IfcIdsRequirementToSysmlRequirement: "sysml2",
  IfcPipeSegmentToEpanetPipe: "epanet",
  IfcDistributionPortToEpanetNode: "epanet",
  IfcCableSegmentToOpenDssLine: "opendss",
  IfcProductToStepProduct: "step",
  IfcElementToUsdPrim: "usd",
};

describe("IFC Polyglot TGG Rules", () => {
  it("registers all 15 bidirectional rules across 7 partner languages in ifcPolyglotConfig", () => {
    assert.deepStrictEqual(ifcPolyglotConfig.languages, [
      "energyplus",
      "modelica",
      "sysml2",
      "epanet",
      "opendss",
      "step",
      "usd",
    ]);
    assert.strictEqual(ifcTggRules.length, 15);
    assert.strictEqual(ifcTggPlan.rules.length, 15);

    for (const [ruleName, expectedTargetLang] of Object.entries(EXPECTED_RULE_TARGETS)) {
      const compiled = ifcTggPlan.rules.find((r) => r.ruleName === ruleName);
      assert.ok(compiled, `Expected rule '${ruleName}' in compiled plan`);
      assert.strictEqual(compiled.sourceLang, "ifc");
      assert.strictEqual(compiled.targetLang, expectedTargetLang);
      assert.ok(compiled.sourceNodeType && compiled.sourceNodeType !== "UnknownNode");
      assert.ok(compiled.targetNodeType && compiled.targetNodeType !== "UnknownNode");
    }
  });

  it("passes strict Critical Pair Analysis (CPA) with zero conflicts and zero information leaks", () => {
    assert.strictEqual(
      ifcTggPlan.cpaReport.hasConflicts,
      false,
      `Unexpected CPA conflicts: ${JSON.stringify(ifcTggPlan.cpaReport.conflicts)}`,
    );
    assert.strictEqual(ifcTggPlan.cpaReport.conflicts.length, 0);
    assert.strictEqual(ifcTggPlan.cpaReport.cycles.length, 0);
    assert.strictEqual(ifcTggPlan.losslessnessReport.leakedRuleCount, 0);
    assert.strictEqual(ifcTggPlan.losslessnessReport.isFullyLossless, true);
  });

  it("satisfies L2 Semantic Envelope compliance and GetPut/PutGet lens laws across all 15 rules", () => {
    assertSemanticEnvelopeCompliance({
      language: "ifc",
      level: "L2",
      config: ifcPolyglotConfig,
      iterations: 20,
      samples: [
        {
          ruleName: "IfcSpaceToEnergyPlusZone",
          sourceLang: "ifc",
          targetLang: "energyplus",
          perturbTargetProp: "volumeM3",
          makeSource: (i, rand) => ({
            kind: "IfcSpace",
            name: `Office_${100 + i}`,
            properties: {
              name: `Office_${100 + i}`,
              grossVolumeM3: 60.0 + rand() * 300.0,
              netFloorAreaM2: 20.0 + rand() * 100.0,
            },
          }),
        },
        {
          ruleName: "IfcWallBoundaryToEnergyPlusSurface",
          sourceLang: "ifc",
          targetLang: "energyplus",
          perturbTargetProp: "uValueWPerM2K",
          makeSource: (i, rand) => ({
            kind: "IfcRelSpaceBoundary",
            name: `SouthWallBnd_${i}`,
            properties: {
              name: `SouthWallBnd_${i}`,
              spaceName: `Office_${100 + i}`,
              boundaryCondition: "EXTERNAL",
              areaM2: 10.0 + rand() * 40.0,
              thermalTransmittance: 0.15 + rand() * 1.5,
            },
          }),
        },
        {
          ruleName: "IfcWindowToEnergyPlusFenestration",
          sourceLang: "ifc",
          targetLang: "energyplus",
          perturbTargetProp: "uValueWPerM2K",
          makeSource: (i, rand) => ({
            kind: "IfcWindow",
            name: `SouthOfficeWindow_${i}`,
            properties: {
              name: `SouthOfficeWindow_${i}`,
              overallHeightM: 1.2 + rand() * 1.5,
              overallWidthM: 1.5 + rand() * 2.5,
              thermalTransmittance: 0.8 + rand() * 2.0,
            },
          }),
        },
        {
          ruleName: "IfcSpaceToModelicaThermalZone",
          sourceLang: "ifc",
          targetLang: "modelica",
          perturbTargetProp: "V",
          makeSource: (i, rand) => ({
            kind: "IfcSpace",
            name: `Office_${200 + i}`,
            properties: {
              name: `Office_${200 + i}`,
              grossVolumeM3: 80.0 + rand() * 250.0,
              targetTempK: 292.15 + rand() * 6.0,
            },
          }),
        },
        {
          ruleName: "IfcDuctToModelicaFluidPipe",
          sourceLang: "ifc",
          targetLang: "modelica",
          perturbTargetProp: "length",
          makeSource: (i, rand) => ({
            kind: "IfcDuctSegment",
            name: `SupplyDuct_${i}`,
            properties: {
              name: `SupplyDuct_${i}`,
              lengthM: 2.0 + rand() * 25.0,
              hydraulicDiameterM: 0.2 + rand() * 0.6,
            },
          }),
        },
        {
          ruleName: "IfcBuildingToModelicaModel",
          sourceLang: "ifc",
          targetLang: "modelica",
          perturbTargetProp: "elevationM",
          makeSource: (i, rand) => ({
            kind: "IfcBuilding",
            name: `OfficeBuilding_${i}`,
            properties: {
              name: `OfficeBuilding_${i}`,
              elevationOfRefHeightM: rand() * 150.0,
            },
          }),
        },
        {
          ruleName: "IfcBuildingElementToSysmlPartDef",
          sourceLang: "ifc",
          targetLang: "sysml2",
          makeSource: (i) => ({
            kind: "IfcBuildingElement",
            name: `SouthExteriorWall_${i}`,
            properties: {
              name: `SouthExteriorWall_${i}`,
              ifcType: "IFCWALL",
            },
          }),
        },
        {
          ruleName: "IfcSpaceToSysmlPartUsage",
          sourceLang: "ifc",
          targetLang: "sysml2",
          perturbTargetProp: "floorAreaM2",
          makeSource: (i, rand) => ({
            kind: "IfcSpace",
            name: `Meeting_${200 + i}`,
            properties: {
              name: `Meeting_${200 + i}`,
              netFloorAreaM2: 30.0 + rand() * 60.0,
              grossVolumeM3: 90.0 + rand() * 180.0,
            },
          }),
        },
        {
          ruleName: "IfcDistributionSystemToSysmlSubsystem",
          sourceLang: "ifc",
          targetLang: "sysml2",
          makeSource: (i) => ({
            kind: "IfcDistributionSystem",
            name: `SupplyAirSystem_${i}`,
            properties: {
              name: `SupplyAirSystem_${i}`,
              predefinedType: "AIRCONDITIONING",
            },
          }),
        },
        {
          ruleName: "IfcIdsRequirementToSysmlRequirement",
          sourceLang: "ifc",
          targetLang: "sysml2",
          makeSource: (i) => ({
            kind: "IfcIdsRequirement",
            name: `WallFireRatingReq_${i}`,
            properties: {
              name: `WallFireRatingReq_${i}`,
              propertyName: "FireRating",
              requiredValue: "2HR",
            },
          }),
        },
        {
          ruleName: "IfcPipeSegmentToEpanetPipe",
          sourceLang: "ifc",
          targetLang: "epanet",
          perturbTargetProp: "length",
          makeSource: (i, rand) => ({
            kind: "IfcPipeSegment",
            name: `ChilledWaterPipe_${i}`,
            properties: {
              name: `ChilledWaterPipe_${i}`,
              lengthM: 5.0 + rand() * 50.0,
              diameterMm: 50.0 + rand() * 150.0,
              roughnessMm: 0.045,
            },
          }),
        },
        {
          ruleName: "IfcDistributionPortToEpanetNode",
          sourceLang: "ifc",
          targetLang: "epanet",
          perturbTargetProp: "elevation",
          makeSource: (i, rand) => ({
            kind: "IfcDistributionPort",
            name: `Port_${i}`,
            properties: {
              name: `Port_${i}`,
              elevationM: rand() * 12.0,
              flowRateLps: 0.5 + rand() * 4.0,
            },
          }),
        },
        {
          ruleName: "IfcCableSegmentToOpenDssLine",
          sourceLang: "ifc",
          targetLang: "opendss",
          perturbTargetProp: "length",
          makeSource: (i, rand) => ({
            kind: "IfcCableSegment",
            name: `FeederCable_${i}`,
            properties: {
              name: `FeederCable_${i}`,
              lengthM: 10.0 + rand() * 100.0,
            },
          }),
        },
        {
          ruleName: "IfcProductToStepProduct",
          sourceLang: "ifc",
          targetLang: "step",
          makeSource: (i) => ({
            kind: "IfcProduct",
            name: `DoorLeaf_${i}`,
            properties: {
              name: `DoorLeaf_${i}`,
              globalId: `0Door10100000000000${i}`,
            },
          }),
        },
        {
          ruleName: "IfcElementToUsdPrim",
          sourceLang: "ifc",
          targetLang: "usd",
          makeSource: (i) => ({
            kind: "IfcElement",
            name: `RoofSlab_${i}`,
            properties: {
              name: `RoofSlab_${i}`,
              ifcType: "IFCSLAB",
            },
          }),
        },
      ],
    });
  });

  it("synchronizes simple-building.ifc entities forward and backward via PolyglotTransformer", () => {
    const transformer = createIfcTggTransformer();
    const officeNode: PolyglotNode = {
      kind: "IfcSpace",
      name: "Office_101",
      properties: {
        name: "Office_101",
        grossVolumeM3: 90.0,
        netFloorAreaM2: 30.0,
        targetTempK: 294.15,
      },
    };

    const epResult = transformer.evaluateRuleForward(officeNode, "energyplus", "simple:office:ep");
    assert.ok(epResult);
    assert.strictEqual(epResult.matchedRule.rule.name, "IfcSpaceToEnergyPlusZone");
    assert.strictEqual(epResult.targetNode.kind, "ThermalZone");
    assert.strictEqual(epResult.targetNode.properties?.["volumeM3"], 90.0);

    const moResult = transformer.evaluateRuleForward(officeNode, "modelica", "simple:office:mo");
    assert.ok(moResult);
    assert.strictEqual(moResult.matchedRule.rule.name, "IfcSpaceToModelicaThermalZone");
    assert.strictEqual(moResult.targetNode.kind, "ComponentClause");
    assert.strictEqual(moResult.targetNode.properties?.["T_start"], 294.15);

    const sysmlResult = transformer.evaluateRuleForward(officeNode, "sysml2", "simple:office:sysml");
    assert.ok(sysmlResult);
    assert.strictEqual(sysmlResult.matchedRule.rule.name, "IfcSpaceToSysmlPartUsage");
    assert.strictEqual(sysmlResult.targetNode.kind, "PartUsage");

    // Backward round-trip from Modelica ComponentClause back to IfcSpace
    const bwdIfc = transformer.evaluateRuleBackward(moResult.targetNode, "ifc", {
      threadId: "simple:office:mo",
    });
    assert.ok(bwdIfc);
    assert.strictEqual(bwdIfc.sourceNode.kind, "IfcSpace");
    assert.strictEqual(bwdIfc.sourceNode.properties?.["grossVolumeM3"], 90.0);
  });
});
