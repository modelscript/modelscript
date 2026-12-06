// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { synthesizeAbstractProcessPlan } from "../src/capp/capp-synthesizer.js";
import { extractProductSpecFromStepAndQif, extractProductSpecFromSysmlAndBom } from "../src/capp/feature-recognizer.js";
import { createReferenceDroneAssemblySpec, type ProductAssemblySpec } from "../src/capp/product-spec.js";
import { specializeProcessPlan } from "../src/capp/specializer.js";

describe("@modelscript/manufacturing CAPP pipeline", () => {
  it("extracts normalized parts and features from STEP and QIF XML", () => {
    const stepText = `
ISO-10303-21;
DATA;
#10 = PRODUCT('TI-BRK-100','Motor Bracket','Ti-6Al-4V aerospace motor bracket',(#1));
#20 = CARTESIAN_POINT('origin',(0.0,0.0,0.0));
#21 = CARTESIAN_POINT('corner',(90.0,70.0,45.0));
#30 = B_SPLINE_SURFACE_WITH_KNOTS('overhang_rib',3,3,((#20)),.UNSPECIFIED.,.F.,.F.,.F.,(4,4),(4,4),(0.,1.),(0.,1.),.UNSPECIFIED.);
#31 = CYLINDRICAL_SURFACE('motor_bore',#20,11.0);
#32 = ADVANCED_FACE('mounting_planar_face',(#30),#31,.T.);
ENDSEC;
`;
    const qifXml = `
<QIFDocument>
  <Characteristics>
    <CharacteristicDefinition id="QIF-BORE-22">
      <Name>Motor Bore Diameter</Name>
      <NominalValue>22.0</NominalValue>
      <PlusTolerance>0.015</PlusTolerance>
      <MinusTolerance>0.015</MinusTolerance>
      <TargetRoughness>0.8</TargetRoughness>
    </CharacteristicDefinition>
    <CharacteristicDefinition id="QIF-FLAT-1">
      <Name>Datum Planar Face</Name>
      <NominalValue>45.0</NominalValue>
      <PlusTolerance>0.05</PlusTolerance>
      <MinusTolerance>0.05</MinusTolerance>
    </CharacteristicDefinition>
  </Characteristics>
</QIFDocument>
`;

    const spec = extractProductSpecFromStepAndQif({
      assemblyName: "STEP QIF Bracket",
      stepText,
      qifXml,
      targetUnitsPerYear: 5000,
    });

    assert.equal(spec.parts.length, 1);
    const part = spec.parts[0]!;
    assert.equal(part.partNumber, "TI-BRK-100");
    assert.equal(part.materialHint, "Ti-6Al-4V");
    assert.deepEqual(part.boundingBoxMm, [90, 70, 45]);
    assert.ok(part.features.some((f) => f.kind === "overhang"));
    const bore = part.features.find((f) => f.kind === "bore");
    assert.ok(bore);
    assert.equal(bore.qifCharacteristicId, "QIF-BORE-22");
    assert.equal(bore.nominalMm, 22);
    assert.equal(bore.tolerancePlusMm, 0.015);
    assert.equal(part.tightestToleranceMm, 0.015);
    assert.equal(part.targetRoughnessRaUm, 0.8);
    assert.equal(spec.targetUnitsPerYear, 5000);
  });

  it("extracts SysML part/connect relationships and merges BOM rows", () => {
    const sysmlText = `
package DroneSys {
  part def MotorBracket {
    attribute partNumber = "DRN-MB-001";
    attribute features = "overhang bore";
  }
  part def AvionicsHousing {
    attribute partNumber = "DRN-AH-002";
  }
  part def FlightControllerPcb {
    attribute partNumber = "DRN-FC-003";
  }
  part def DronePodAssembly {
    part housing : AvionicsHousing;
    part bracket : MotorBracket;
    part pcb : FlightControllerPcb;
    connect housing.mount to bracket.flange;
    connect housing.slot to pcb.edge;
  }
}
`;

    const spec = extractProductSpecFromSysmlAndBom({
      assemblyName: "Drone SysML Assembly",
      sysmlText,
      bomRows: [
        { partNumber: "DRN-AH-002", material: "PEEK 450G", annualVolume: 8000, kind: "polymer" },
        { partNumber: "DRN-MB-001", material: "Ti-6Al-4V", annualVolume: 8000, kind: "metal" },
        { partNumber: "DRN-FC-003", material: "FR4 / SAC305", annualVolume: 8000, kind: "pcb" },
        { partNumber: "DRN-SH-004", material: "Al-5052-H32", annualVolume: 8000, kind: "sheet" },
      ],
      targetUnitsPerYear: 8000,
    });

    assert.equal(spec.parts.length, 4);
    assert.equal(spec.joins.length, 2);
    assert.equal(spec.joins[0]?.parentPartId, "housing");
    assert.equal(spec.joins[0]?.childPartId, "bracket");
    assert.equal(spec.joins[0]?.joinKind, "fastener");

    const housing = spec.parts.find((p) => p.partNumber === "DRN-AH-002");
    assert.ok(housing);
    assert.equal(housing.materialHint, "PEEK 450G");
    assert.ok(housing.features.some((f) => f.kind === "thin_wall"));

    const sheet = spec.parts.find((p) => p.partNumber === "DRN-SH-004");
    assert.ok(sheet);
    assert.ok(sheet.features.some((f) => f.kind === "sheet_bend"));
  });

  it("synthesizes DIN 8580 branches and assembly join dependencies on the reference drone spec", () => {
    const assembly = createReferenceDroneAssemblySpec();
    const plan = synthesizeAbstractProcessPlan(assembly);

    assert.equal(plan.assemblyId, assembly.assemblyId);
    assert.ok(plan.taktTimeSec > 0);

    const bracketSteps = plan.steps.filter((s) => s.partId === "motor-bracket");
    assert.deepEqual(
      bracketSteps.map((s) => s.umpKind),
      ["lpbf", "heat-treat", "cnc", "inspect"],
    );

    const housingSteps = plan.steps.filter((s) => s.partId === "avionics-housing");
    assert.deepEqual(
      housingSteps.map((s) => s.umpKind),
      ["molding", "inspect"],
    );

    const pcbSteps = plan.steps.filter((s) => s.partId === "flight-controller-pcb");
    assert.deepEqual(
      pcbSteps.map((s) => s.umpKind),
      ["joining", "inspect"],
    );
    assert.equal(pcbSteps[0]?.idealArchetypeId, "IdealReflowOven");

    const joinSteps = plan.steps.filter((s) => s.stepId.startsWith("assy-join-"));
    assert.equal(joinSteps.length, 2);
    assert.ok(
      joinSteps[0]?.dependsOn.includes(housingSteps[1]!.stepId) &&
        joinSteps[0]?.dependsOn.includes(bracketSteps[3]!.stepId),
    );
  });

  it("specializes reference drone plan with valid UMP bindings and scales machines with volume", () => {
    const baseSpec = createReferenceDroneAssemblySpec();
    const basePlan = synthesizeAbstractProcessPlan(baseSpec);
    const factoryLow = specializeProcessPlan(basePlan, { targetOee: 0.85 });

    assert.equal(factoryLow.allocations.length, basePlan.steps.length);
    for (const alloc of factoryLow.allocations) {
      assert.equal(alloc.validationValid, true, `Binding invalid for ${alloc.stepId}`);
      assert.ok(alloc.cycleTimeSec > 0);
      assert.ok(alloc.energyKwh > 0);
      assert.ok(alloc.requiredMachines >= 1);
      assert.ok(alloc.footprintPowerKw > 0);
    }
    assert.ok(factoryLow.totalEnergyKwhPerAssembly > 0);

    // Check all 3 primary manufacturing branches mapped to expected concrete manifests
    const lpbfAlloc = factoryLow.allocations.find((a) => a.umpKind === "lpbf");
    const moldingAlloc = factoryLow.allocations.find((a) => a.umpKind === "molding");
    const smtAlloc = factoryLow.allocations.find(
      (a) => a.partId === "flight-controller-pcb" && a.umpKind === "joining",
    );
    assert.equal(lpbfAlloc?.umpManifest.name, "@mfg-process/lpbf-additive");
    assert.equal(lpbfAlloc?.materialManifest.name, "@mfg-material/ti-6al-4v");
    assert.equal(moldingAlloc?.umpManifest.name, "@mfg-process/injection-molding");
    assert.equal(moldingAlloc?.materialManifest.name, "@mfg-material/peek-450g");
    assert.equal(smtAlloc?.umpManifest.name, "@mfg-process/smt-reflow-soldering");
    assert.equal(smtAlloc?.materialManifest.name, "@mfg-material/sac305-solder-paste");

    // Verify machine multiplicity scales up when targetUnitsPerYear increases 10x
    const highVolSpec: ProductAssemblySpec = {
      ...baseSpec,
      targetUnitsPerYear: baseSpec.targetUnitsPerYear * 10,
    };
    const highPlan = synthesizeAbstractProcessPlan(highVolSpec);
    const factoryHigh = specializeProcessPlan(highPlan, { targetOee: 0.85 });

    assert.ok(
      factoryHigh.totalMachines > factoryLow.totalMachines,
      `Expected totalMachines to scale: low=${factoryLow.totalMachines}, high=${factoryHigh.totalMachines}`,
    );
  });

  it("synthesizes and specializes sheet-metal forming and prismatic CNC branches", () => {
    const customSpec: ProductAssemblySpec = {
      assemblyId: "sheet-and-plate",
      name: "Sheet & Prismatic Subassembly",
      targetUnitsPerYear: 12000,
      shiftsPerDay: 2,
      operatingDaysPerYear: 250,
      parts: [
        {
          partId: "shield-cover",
          partNumber: "SH-001",
          name: "EMI Shield Cover",
          materialHint: "Al-5052-H32",
          boundingBoxMm: [120, 100, 15],
          volumeMm3: 24000,
          massKg: 0.064,
          annualVolume: 12000,
          features: [
            {
              featureId: "sh-bend-1",
              kind: "sheet_bend",
              nominalMm: 90,
              tolerancePlusMm: 0.1,
              toleranceMinusMm: 0.1,
            },
          ],
          tightestToleranceMm: 0.1,
          targetRoughnessRaUm: 1.6,
        },
        {
          partId: "base-plate",
          partNumber: "BP-002",
          name: "Al-7075 Base Plate",
          materialHint: "Al-7075-T6",
          boundingBoxMm: [140, 110, 18],
          volumeMm3: 180000,
          massKg: 0.506,
          annualVolume: 12000,
          features: [
            {
              featureId: "bp-pocket-1",
              kind: "pocket",
              nominalMm: 60,
              tolerancePlusMm: 0.02,
              toleranceMinusMm: 0.02,
              targetRoughnessRaUm: 0.8,
            },
          ],
          tightestToleranceMm: 0.02,
          targetRoughnessRaUm: 0.8,
        },
      ],
      joins: [],
    };

    const plan = synthesizeAbstractProcessPlan(customSpec);
    const factory = specializeProcessPlan(plan);

    const formingAlloc = factory.allocations.find((a) => a.partId === "shield-cover" && a.umpKind === "forming");
    const cncAlloc = factory.allocations.find((a) => a.partId === "base-plate" && a.umpKind === "cnc");

    assert.ok(formingAlloc);
    assert.equal(formingAlloc.idealArchetype.archetypeId, "IdealServoPress");
    assert.equal(formingAlloc.umpManifest.name, "@mfg-process/sheet-metal-stamping");
    assert.equal(formingAlloc.materialManifest.name, "@mfg-material/al-5052-h32");
    assert.equal(formingAlloc.validationValid, true);

    assert.ok(cncAlloc);
    assert.equal(cncAlloc.idealArchetype.archetypeId, "IdealVMC");
    assert.equal(cncAlloc.umpManifest.name, "@mfg-process/cnc-3axis-milling");
    assert.equal(cncAlloc.materialManifest.name, "@mfg-material/al-7075-t6");
    assert.equal(cncAlloc.validationValid, true);
  });
});
