// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  AllotropeErrorCode,
  allotropeLanguage,
  executeAllotropeAction,
  getAllotropeDocumentSymbols,
  getAllotropeHover,
  lintAllotrope,
  lowerAllotropeToDae,
  parseAllotrope,
  validateAllotrope,
} from "../src/index.js";

const VALID_CHROMATOGRAPHY_ASM = JSON.stringify(
  {
    "$asm.manifest": "http://purl.allotrope.org/manifests/chromatography/BENCHLING/2023/09/chromatography.manifest",
    "liquid chromatography aggregate document": {
      "device control aggregate document": {
        "device control document": [
          {
            "device type": "HPLC",
            "product manufacturer": "Agilent",
            "model number": "1260 Infinity II",
          },
        ],
      },
      "measurement aggregate document": {
        "measurement document": [
          {
            "measurement identifier": "LC_RUN_01",
            "measurement time": "2026-01-15T10:30:00Z",
            "sample document": {
              "sample identifier": "MAB_BATCH_42",
            },
            "detection type": "UV absorbance",
            wavelength: { value: 280, unit: "nm" },
            "flow rate": { value: 1.0, unit: "mL/min" },
            "column temperature": { value: 30.0, unit: "degC" },
            "peak list": {
              peak: [
                {
                  "peak identifier": "PK_MONOMER",
                  "peak index": 1,
                  "written name": "IgG1 Monomer",
                  "peak retention time": { value: 6.42, unit: "min" },
                  "peak area": { value: 1450.5, unit: "mAU*s" },
                  "peak height": { value: 120.4, unit: "mAU" },
                  "peak width at half height": { value: 0.18, unit: "min" },
                },
                {
                  "peak identifier": "PK_AGGREGATE",
                  "peak index": 2,
                  "written name": "HMW Aggregate",
                  "peak retention time": { value: 5.15, unit: "min" },
                  "peak area": { value: 42.1, unit: "mAU*s" },
                  "peak height": { value: 4.8, unit: "mAU" },
                },
              ],
            },
            "chromatogram data cube": {
              label: "UV280",
              "cube-structure": {
                measures: [{ unit: "mAU" }],
              },
              data: {
                dimensions: [[0.0, 2.5, 5.15, 6.42, 10.0]],
                measures: [[0.1, 0.2, 4.8, 120.4, 0.15]],
              },
            },
          },
        ],
      },
    },
  },
  null,
  2,
);

const VALID_BIOREACTOR_ASM = JSON.stringify(
  {
    "$asm.manifest":
      "http://purl.allotrope.org/manifests/cell-culture-analyzer/BENCHLING/2023/09/cell-culture-analyzer.manifest",
    "cell culture analyzer aggregate document": {
      "measurement aggregate document": {
        "measurement document": [
          {
            "measurement identifier": "BRX_01_DAY4",
            "sample identifier": "CHO_FEED_04",
            pH: { value: 7.12, unit: "pH" },
            temperature: { value: 37.0, unit: "degC" },
            "dissolved oxygen": { value: 45.0, unit: "%" },
            "viable cell density": { value: 12.4, unit: "10^6 cells/mL" },
            absorbance: { value: 0.85, unit: "AU" },
          },
        ],
      },
    },
  },
  null,
  2,
);

test("Allotrope Parser: parses ASM manifest, chromatography measurements, peaks, and data cubes", () => {
  const doc = parseAllotrope(VALID_CHROMATOGRAPHY_ASM, "run01.asm.json");

  assert.equal(doc.hasAsmManifest, true);
  assert.ok(doc.asmManifest?.includes("chromatography.manifest"));
  assert.equal(doc.hasMeasurementAggregate, true);
  assert.equal(doc.deviceControl?.productManufacturer, "Agilent");
  assert.equal(doc.measurements.length, 1);

  const meas = doc.measurements[0]!;
  assert.equal(meas.measurementId, "LC_RUN_01");
  assert.equal(meas.technique, "chromatography");
  assert.equal(meas.sampleId, "MAB_BATCH_42");
  assert.equal(meas.quantities.get("wavelength")?.value, 280);
  assert.equal(meas.quantities.get("flow rate")?.unit, "mL/min");

  assert.equal(meas.peaks.length, 2);
  assert.equal(meas.peaks[0]!.identifier, "PK_MONOMER");
  assert.equal(meas.peaks[0]!.retentionTime?.value, 6.42);
  assert.equal(meas.peaks[0]!.peakArea?.value, 1450.5);
  assert.equal(meas.dataCubes.length, 1);
  assert.equal(meas.dataCubes[0]!.measures.length, 5);
  assert.equal(allotropeLanguage.name, "allotrope");
});

test("Allotrope Parser: parses bioreactor / spectrometry measurement channels", () => {
  const doc = parseAllotrope(VALID_BIOREACTOR_ASM);
  assert.equal(doc.measurements.length, 1);
  const meas = doc.measurements[0]!;
  assert.equal(meas.technique, "bioreactor");
  assert.equal(meas.quantities.get("pH")?.value, 7.12);
  assert.equal(meas.quantities.get("dissolved oxygen")?.value, 45.0);
  assert.equal(meas.quantities.get("viable cell density")?.unit, "10^6 cells/mL");
});

test("Allotrope Linter: returns 0 diagnostics on valid chromatography and bioreactor ASM", () => {
  assert.equal(lintAllotrope(parseAllotrope(VALID_CHROMATOGRAPHY_ASM)).length, 0);
  assert.equal(lintAllotrope(parseAllotrope(VALID_BIOREACTOR_ASM)).length, 0);
});

test("Allotrope Linter: detects missing $asm.manifest, invalid units, negative peak area, and negative retention time", () => {
  const flawed = JSON.stringify(
    {
      "measurement aggregate document": {
        "measurement document": [
          {
            "measurement identifier": "M1",
            temperature: { value: 25.0, unit: "bogus_unit" },
            "peak list": {
              peak: [
                {
                  "peak identifier": "BAD_PEAK",
                  "peak retention time": { value: -1.2, unit: "min" },
                  "peak area": { value: -50.0, unit: "mAU*s" },
                },
              ],
            },
          },
          {
            "measurement identifier": "M1",
            "peak list": { peak: [] },
          },
        ],
      },
    },
    null,
    2,
  );

  const doc = parseAllotrope(flawed);
  const diags = lintAllotrope(doc);

  assert.ok(diags.some((d) => d.code === AllotropeErrorCode.MISSING_ASM_MANIFEST.code));
  assert.ok(diags.some((d) => d.code === AllotropeErrorCode.INVALID_MEASUREMENT_UNIT.code));
  assert.ok(diags.some((d) => d.code === AllotropeErrorCode.NEGATIVE_RETENTION_TIME.code));
  assert.ok(diags.some((d) => d.code === AllotropeErrorCode.NEGATIVE_PEAK_AREA.code));
  assert.ok(diags.some((d) => d.code === AllotropeErrorCode.DUPLICATE_MEASUREMENT_ID.code));
  assert.ok(diags.some((d) => d.code === AllotropeErrorCode.EMPTY_PEAK_LIST.code));
});

test("Allotrope DAE Lowering: lowers measurement channels and peaks into structurally square DAEBuilder", () => {
  const chromDoc = parseAllotrope(VALID_CHROMATOGRAPHY_ASM);
  const chromDae = lowerAllotropeToDae(chromDoc);
  assert.notEqual(chromDae.lookupVariable("ch_LC_RUN_01_wavelength"), -1);
  assert.notEqual(chromDae.lookupVariable("peak_LC_RUN_01_PK_MONOMER"), -1);
  assert.notEqual(chromDae.lookupVariable("signal_LC_RUN_01"), -1);
  assert.equal(
    chromDae.variables().length,
    chromDae.equations().length,
    "Expected structurally square chromatography DAE",
  );

  const bioDoc = parseAllotrope(VALID_BIOREACTOR_ASM);
  const bioDae = lowerAllotropeToDae(bioDoc);
  assert.notEqual(bioDae.lookupVariable("ch_BRX_01_DAY4_pH"), -1);
  assert.notEqual(bioDae.lookupVariable("ch_BRX_01_DAY4_dissolved_oxygen"), -1);
  assert.equal(bioDae.variables().length, bioDae.equations().length, "Expected structurally square bioreactor DAE");
});

test("Allotrope LSP: validateAllotrope, symbols, hover, and actions work", async () => {
  assert.equal(validateAllotrope(VALID_CHROMATOGRAPHY_ASM).length, 0);

  const symbols = getAllotropeDocumentSymbols(VALID_CHROMATOGRAPHY_ASM);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.ok(root.children && root.children.length === 1);
  assert.equal(root.children[0]!.name, "LC_RUN_01");
  assert.ok(root.children[0]!.children?.some((c) => c.name === "PK_MONOMER"));

  const lines = VALID_CHROMATOGRAPHY_ASM.split("\n");
  const peakLine = lines.findIndex((l) => l.includes("PK_MONOMER"));
  assert.ok(peakLine >= 0);
  const hover = getAllotropeHover(VALID_CHROMATOGRAPHY_ASM, { line: peakLine, character: 10 });
  assert.ok(hover);
  assert.ok(hover.contents.value.includes("PK_MONOMER"));
  assert.ok(hover.contents.value.includes("1450.5"));

  const summary = (await executeAllotropeAction("allotrope_to_dae", VALID_CHROMATOGRAPHY_ASM)) as {
    modelName: string;
    variableCount: number;
    equationCount: number;
  };
  assert.equal(summary.variableCount, summary.equationCount);
  assert.ok(summary.variableCount >= 10);
});
