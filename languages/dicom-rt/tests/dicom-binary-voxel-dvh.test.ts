// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeAllVoxelizedDvhs,
  evaluateDicomRtDosimetry,
  pointInPolygon2D,
  sampleDoseGridAtLps,
} from "../src/dosimetry/index.js";
import { isDicomPart10Binary, parseDicomElements, parseDicomRt, serializeDicomRtBinary } from "../src/parser/index.js";
import type { DicomRtDocument, DicomRtSourceRange } from "../src/types.js";

const DUMMY_RANGE: DicomRtSourceRange = {
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 1,
  startOffset: 0,
  endOffset: 1,
};

function makeBoxContour(cx: number, cy: number, halfW: number, z: number): [number, number, number][] {
  return [
    [cx - halfW, cy - halfW, z],
    [cx + halfW, cy - halfW, z],
    [cx + halfW, cy + halfW, z],
    [cx - halfW, cy + halfW, z],
  ];
}

describe("DICOM Part 10 (.dcm) Binary Parser & 3D Voxelized DVH Engine", () => {
  it("serializes and parses binary DICOM Part 10 RTSTRUCT + RTDOSE + RTPLAN and computes exact voxelized DVHs", () => {
    const rows = 20;
    const cols = 20;
    const frames = 5;
    const spacingMm = 5.0; // grid covers x in [0, 95], y in [0, 95], z in [0, 20]
    const valuesGy = new Float32Array(rows * cols * frames);

    // Populate regional dose in LPS coordinates:
    // - PTV region: x in [15, 45], y in [15, 45] -> 60 Gy
    // - Heart region: x in [55, 85], y in [15, 45] -> 15 Gy
    // - SpinalCord region: x in [40, 60], y in [65, 85] -> 5 Gy
    for (let f = 0; f < frames; f++) {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = c * spacingMm;
          const y = r * spacingMm;
          let dose = 1.0;
          if (x >= 15 && x <= 45 && y >= 15 && y <= 45) {
            dose = 60.0;
          } else if (x >= 55 && x <= 85 && y >= 15 && y <= 45) {
            dose = 15.0;
          } else if (x >= 40 && x <= 60 && y >= 65 && y <= 85) {
            dose = 5.0;
          }
          valuesGy[f * rows * cols + r * cols + c] = dose;
        }
      }
    }

    const zSlices = [0, 5, 10, 15, 20];
    const sourceDoc: DicomRtDocument = {
      planId: "THORAX-IMRT-01",
      planLabel: "ThoracicStereotactic",
      patientId: "HUMAN-TWIN-001",
      frameOfReferenceUid: "1.2.826.0.1.3680043.9.9999.1",
      prescribedDoseGy: 60.0,
      fractions: 30,
      structures: [
        {
          roiNumber: 1,
          name: "PTV_Lung",
          interpretedType: "PTV",
          color: [255, 0, 0],
          volumeCc: 18.0,
          contours: zSlices.map((z) => ({
            z,
            geometricType: "CLOSED_PLANAR",
            points: makeBoxContour(30, 30, 14, z),
          })),
          range: DUMMY_RANGE,
        },
        {
          roiNumber: 2,
          name: "Heart",
          interpretedType: "ORGAN",
          color: [255, 100, 100],
          volumeCc: 18.0,
          maxDoseLimitGy: 30.0,
          meanDoseLimitGy: 20.0,
          contours: zSlices.map((z) => ({
            z,
            geometricType: "CLOSED_PLANAR",
            points: makeBoxContour(70, 30, 14, z),
          })),
          range: DUMMY_RANGE,
        },
        {
          roiNumber: 3,
          name: "SpinalCord",
          interpretedType: "ORGAN",
          color: [255, 255, 0],
          volumeCc: 8.0,
          maxDoseLimitGy: 45.0,
          contours: zSlices.map((z) => ({
            z,
            geometricType: "CLOSED_PLANAR",
            points: makeBoxContour(50, 75, 9, z),
          })),
          range: DUMMY_RANGE,
        },
      ],
      beams: [
        {
          beamNumber: 1,
          name: "AP_6MV",
          modality: "PHOTON",
          treatmentDeliveryType: "TREATMENT",
          energyMeV: 6,
          metersetMu: 240,
          doseRateMuPerMin: 600,
          controlPoints: [],
          range: DUMMY_RANGE,
        },
      ],
      dvhs: [],
      doseGrid: {
        rows,
        columns: cols,
        numberOfFrames: frames,
        pixelSpacingMm: [spacingMm, spacingMm],
        imagePositionPatientMm: [0, 0, 0],
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        gridFrameOffsetVectorMm: zSlices,
        doseGridScalingGy: 0.001,
        valuesGy,
      },
      range: DUMMY_RANGE,
    };

    const dcmBytes = serializeDicomRtBinary(sourceDoc);
    assert.equal(isDicomPart10Binary(dcmBytes), true);

    const rawElements = parseDicomElements(dcmBytes);
    assert.ok(rawElements.some((e) => e.tag === "00020010"));
    assert.ok(rawElements.some((e) => e.tag === "7FE00010"));

    const parsed = parseDicomRt(dcmBytes, "file:///thorax_rt.dcm");
    assert.equal(parsed.patientId, "HUMAN-TWIN-001");
    assert.equal(parsed.planId, "THORAX-IMRT-01");
    assert.equal(parsed.prescribedDoseGy, 60);
    assert.equal(parsed.fractions, 30);
    assert.equal(parsed.structures.length, 3);
    assert.equal(parsed.beams.length, 1);
    assert.ok(parsed.doseGrid);
    assert.equal(parsed.doseGrid.rows, rows);
    assert.equal(parsed.doseGrid.columns, cols);
    assert.equal(parsed.doseGrid.numberOfFrames, frames);

    // Check FMA anatomy auto-inference
    const heart = parsed.structures.find((s) => s.name === "Heart");
    const cord = parsed.structures.find((s) => s.name === "SpinalCord");
    const ptv = parsed.structures.find((s) => s.name === "PTV_Lung");
    assert.equal(heart?.fmaId, "FMA:7088");
    assert.equal(cord?.fmaId, "FMA:7647");
    assert.equal(ptv?.fmaId, "FMA:7195");

    // Check trilinear LPS dose grid sampling
    const ptvCenterDose = sampleDoseGridAtLps(parsed.doseGrid, [30, 30, 10]);
    const heartCenterDose = sampleDoseGridAtLps(parsed.doseGrid, [70, 30, 10]);
    assert.ok(ptvCenterDose !== null && Math.abs(ptvCenterDose - 60) < 0.05);
    assert.ok(heartCenterDose !== null && Math.abs(heartCenterDose - 15) < 0.05);
    assert.equal(sampleDoseGridAtLps(parsed.doseGrid, [200, 200, 10]), null);
    assert.equal(pointInPolygon2D(30, 30, makeBoxContour(30, 30, 10, 0)), true);
    assert.equal(pointInPolygon2D(5, 5, makeBoxContour(30, 30, 10, 0)), false);

    // Compute voxelized DVHs directly from binary RTDOSE x RTSTRUCT
    parsed.dvhs = computeAllVoxelizedDvhs(parsed, { numBins: 60 });
    assert.equal(parsed.dvhs.length, 3);

    const ptvDvh = parsed.dvhs.find((d) => d.roiName === "PTV_Lung")!;
    const heartDvh = parsed.dvhs.find((d) => d.roiName === "Heart")!;
    const cordDvh = parsed.dvhs.find((d) => d.roiName === "SpinalCord")!;

    assert.ok(Math.abs(ptvDvh.d95Gy - 60) < 0.1, `Expected PTV D95 ~ 60 Gy, got ${ptvDvh.d95Gy}`);
    assert.ok(Math.abs(heartDvh.meanDoseGy - 15) < 0.1, `Expected Heart mean ~ 15 Gy, got ${heartDvh.meanDoseGy}`);
    assert.ok(Math.abs(cordDvh.maxDoseGy - 5) < 0.1, `Expected Cord max ~ 5 Gy, got ${cordDvh.maxDoseGy}`);

    const summary = evaluateDicomRtDosimetry(parsed);
    assert.equal(summary.roiReports.length, 3);
    assert.ok(summary.roiReports.every((r) => r.withinConstraints));
  });
});
