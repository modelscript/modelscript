// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileProcessPlanArtifacts,
  createReferenceTi64BracketPlan,
  createWorkpieceState,
  emitAasV3JsonForProcessPlan,
  emitGcodeForProcessPlan,
  emitPlcOpenXmlForProcessPlan,
  emitQifPlanXmlForProcessPlan,
  emitRos2TrajectoryForProcessPlan,
  executeProcessPlan,
  REFERENCE_MATERIALS,
  type ProcessPlanUqResult,
} from "../src/index.js";

function makeSampleWorkpiece() {
  return createWorkpieceState({
    id: "wp-codegen-1",
    partNumber: "BRK-500",
    revision: "C",
    geometry: {
      format: "step",
      uri: "cad://bracket.step",
      volumeMm3: 44500,
      massKg: 0.197,
    },
    materialState: {
      materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
      alloyOrGrade: "Ti-6Al-4V",
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: "bore_main",
        qifCharacteristicId: "QIF-501",
        nominalMm: 16.0,
        tolerancePlusMm: 0.025,
        toleranceMinusMm: 0.025,
      },
      {
        featureId: "slot_width",
        qifCharacteristicId: "QIF-502",
        nominalMm: 8.0,
        tolerancePlusMm: 0.05,
        toleranceMinusMm: 0.05,
      },
    ],
  });
}

describe("@modelscript/manufacturing shop-floor codegen", () => {
  it("emits G-code, PLCopen TC6 XML, ROS 2 trajectory, QIF 3.0 XML, and AAS v3 JSON", () => {
    const plan = createReferenceTi64BracketPlan("L0-dae");
    const simRes = executeProcessPlan(plan, makeSampleWorkpiece());

    const gcode = emitGcodeForProcessPlan(plan, simRes.finalWorkpiece);
    assert.ok(gcode.includes("G90 G21 G17"));
    assert.ok(gcode.includes("M03 S4500"));
    assert.ok(gcode.includes("G01 X40.000 Y30.000 F600"));
    assert.ok(gcode.includes("M30"));

    const plcopen = emitPlcOpenXmlForProcessPlan(plan);
    assert.ok(plcopen.includes("http://www.plcopen.org/xml/tc6_0201"));
    assert.ok(plcopen.includes("UMP_CellOrchestrator"));
    assert.ok(plcopen.includes("ReworkCount"));

    const ros2 = JSON.parse(emitRos2TrajectoryForProcessPlan(plan, simRes.finalWorkpiece)) as {
      schema: string;
      trajectory: { points: Array<{ station: string }> };
    };
    assert.equal(ros2.schema, "modelscript.ros2.cell_trajectory.v1");
    assert.equal(ros2.trajectory.points.length, 4);
    assert.equal(ros2.trajectory.points[0]?.station, "lpbf_bay");
    assert.equal(ros2.trajectory.points[2]?.station, "cnc_fixture");

    const aas = emitAasV3JsonForProcessPlan(plan, simRes.finalWorkpiece) as {
      assetAdministrationShells: unknown[];
      submodels: Array<{ idShort: string }>;
    };
    assert.equal(aas.assetAdministrationShells.length, 1);
    assert.deepEqual(
      aas.submodels.map((s) => s.idShort),
      ["ProcessPlan", "MaterialAndToolProvenance", "WorkpieceStateAndKPIs"],
    );

    const artifacts = compileProcessPlanArtifacts(plan, simRes.finalWorkpiece, [
      "gcode",
      "plcopen",
      "ros2",
      "qif",
      "aasx",
    ]);
    assert.equal(artifacts.length, 5);
    assert.deepEqual(
      artifacts.map((a) => a.target),
      ["gcode", "plcopen", "ros2", "qif", "aasx"],
    );
  });

  it("elevates QIF inspection mode to 100_PERCENT when UQ Cpk < 1.33", () => {
    const plan = createReferenceTi64BracketPlan("L0-dae");
    const wp = makeSampleWorkpiece();
    const mockUq: ProcessPlanUqResult = {
      samples: 20,
      seed: 1,
      yieldRate: 0.95,
      scrapRate: 0.05,
      kpiMean: wp.kpis,
      kpiStd: wp.kpis,
      featureStats: [
        { featureId: "bore_main", nominalMm: 16.0, meanMm: 16.01, stdMm: 0.005, cp: 1.67, cpk: 1.0, passRate: 0.95 },
        { featureId: "slot_width", nominalMm: 8.0, meanMm: 8.0, stdMm: 0.005, cp: 3.33, cpk: 3.33, passRate: 1.0 },
      ],
    };

    const qifXml = emitQifPlanXmlForProcessPlan(plan, wp, mockUq);
    assert.ok(qifXml.includes('<CharacteristicDefinition id="1" name="bore_main"'));
    assert.ok(qifXml.includes("<InspectionMode>100_PERCENT</InspectionMode>"));
    assert.ok(qifXml.includes("<InspectionMode>STATISTICAL_AQL</InspectionMode>"));
  });
});
