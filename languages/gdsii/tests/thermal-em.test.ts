// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseGdsiiAscii } from "../src/parser/gdt-parser.js";
import {
  extractGdsiiRfSParameters,
  renderWaveguideFieldSvg,
  simulateGdsiiWaveguide2d,
} from "../src/render/em-photonics.js";
import { renderThermalHeatmapSvg, solveGdsiiThermal } from "../src/render/thermal.js";

const THERMAL_CHIP_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME THERMAL_TEST
UNITS 1e-3 1e-9

BGNSTR
STRNAME CHIP_TOP
  # Active region (layer 2)
  BOUNDARY
  LAYER 2
  DATATYPE 0
  XY 10000: 10000  90000: 10000  90000: 90000  10000: 90000  10000: 10000
  ENDEL
  # Poly gate array (layer 3)
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 20000: 20000  30000: 20000  30000: 80000  20000: 80000  20000: 20000
  ENDEL
  # Metal1 heat-spreading bus (layer 5)
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 40000  100000: 40000  100000: 60000  0: 60000  0: 40000
  ENDEL
  # Metal2 strap (layer 7)
  BOUNDARY
  LAYER 7
  DATATYPE 0
  XY 40000: 0  60000: 0  60000: 100000  40000: 100000  40000: 0
  ENDEL
ENDSTR
ENDLIB
`;

const RF_SPIRAL_INDUCTOR_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME RF_SPIRAL
UNITS 1e-3 1e-9

BGNSTR
STRNAME SPIRAL_TOP
  # 2-turn planar square inductor path on METAL2 (layer 7), 10um trace width
  PATH
  LAYER 7
  DATATYPE 0
  WIDTH 10000
  XY 0: 0  200000: 0  200000: 200000  0: 200000  0: 30000  170000: 30000  170000: 170000  30000: 170000  30000: 60000  140000: 60000
  ENDEL
  # Underpass bridge on METAL1 (layer 5)
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 135000: 55000  220000: 55000  220000: 65000  135000: 65000  135000: 55000
  ENDEL
ENDSTR
ENDLIB
`;

const RF_SINGLE_TRACE_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME RF_TRACE
UNITS 1e-3 1e-9

BGNSTR
STRNAME TRACE_TOP
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 0  50000: 0  50000: 5000  0: 5000  0: 0
  ENDEL
ENDSTR
ENDLIB
`;

const SILICON_WAVEGUIDE_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME WG_TEST
UNITS 1e-3 1e-9

BGNSTR
STRNAME WG_TOP
  # 6um long, 0.5um wide silicon waveguide core on POLY (layer 3)
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 0: 0  6000: 0  6000: 500  0: 500  0: 0
  ENDEL
ENDSTR
ENDLIB
`;

const GAPPED_WAVEGUIDE_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME WG_GAPPED
UNITS 1e-3 1e-9

BGNSTR
STRNAME WG_GAP_TOP
  # Input waveguide segment (0..2.2um)
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 0: 0  2200: 0  2200: 500  0: 500  0: 0
  ENDEL
  # Output waveguide segment separated by 1.6um air/oxide gap (3.8..6.0um)
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 3800: 0  6000: 0  6000: 500  3800: 500  3800: 0
  ENDEL
ENDSTR
ENDLIB
`;

describe("GDSII 3D Electro-Thermal Solver & 2.5D EM / Photonics Extractor", () => {
  it("solves 3D multi-layer steady-state thermal conduction with linear power scaling and hotspot localization", () => {
    const lib = parseGdsiiAscii(THERMAL_CHIP_LAYOUT);
    const ambientC = 25;

    const res1 = solveGdsiiThermal(lib, {
      cols: 32,
      rows: 32,
      ambientC,
      totalPowerW: 0.05,
      hSinkWPerM2K: 10000,
    });

    assert.equal(res1.converged, true);
    assert.equal(res1.cols, 32);
    assert.equal(res1.rows, 32);
    assert.equal(res1.temperatureGrid.length, 32 * 32);
    assert.ok(res1.numZLayers >= 5);
    assert.ok(res1.maxTempC > ambientC, `expected maxTempC > ambientC, got ${res1.maxTempC}`);
    assert.ok(res1.avgTempC > ambientC, `expected avgTempC > ambientC, got ${res1.avgTempC}`);
    assert.ok(res1.minTempC >= ambientC, `expected minTempC >= ambientC, got ${res1.minTempC}`);
    assert.ok(res1.maxResidualC < 1e-4, `thermal residual too large: ${res1.maxResidualC}`);

    // Doubling total power must double steady-state temperature rise (T - ambientC)
    const res2 = solveGdsiiThermal(lib, {
      cols: 32,
      rows: 32,
      ambientC,
      totalPowerW: 0.1,
      hSinkWPerM2K: 10000,
    });
    assert.equal(res2.converged, true);
    const rise1Max = res1.maxTempC - ambientC;
    const rise2Max = res2.maxTempC - ambientC;
    const ratioMax = rise2Max / rise1Max;
    assert.ok(Math.abs(ratioMax - 2.0) < 1e-3, `expected 2.0x max temp rise scaling, got ${ratioMax}`);

    const rise1Avg = res1.avgTempC - ambientC;
    const rise2Avg = res2.avgTempC - ambientC;
    const ratioAvg = rise2Avg / rise1Avg;
    assert.ok(Math.abs(ratioAvg - 2.0) < 1e-3, `expected 2.0x avg temp rise scaling, got ${ratioAvg}`);

    // Localized power source must peak at or adjacent to the source location
    const targetXNorm = 0.25;
    const targetYNorm = 0.75;
    const resLoc = solveGdsiiThermal(lib, {
      cols: 32,
      rows: 32,
      ambientC,
      powerSources: [{ xNorm: targetXNorm, yNorm: targetYNorm, powerWatts: 0.04 }],
    });
    assert.equal(resLoc.converged, true);
    assert.ok(resLoc.hotspotCell !== null);
    const expectedCol = Math.round(targetXNorm * (resLoc.cols - 1));
    const expectedRow = Math.round(targetYNorm * (resLoc.rows - 1));
    const dist = Math.hypot(resLoc.hotspotCell.col - expectedCol, resLoc.hotspotCell.row - expectedRow);
    assert.ok(
      dist <= 2,
      `expected hotspot near (${expectedCol}, ${expectedRow}), got (${resLoc.hotspotCell.col}, ${resLoc.hotspotCell.row})`,
    );

    const svg = renderThermalHeatmapSvg(resLoc);
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes("</svg>"));
    assert.ok(svg.includes('data-layer="thermal-cells"'));
    assert.ok(svg.includes("Hotspot:"));
    assert.ok(svg.includes("°C"));
  });

  it("extracts passive 2-port RF S-parameters and valid Touchstone v1.1 output", () => {
    const spiralLib = parseGdsiiAscii(RF_SPIRAL_INDUCTOR_LAYOUT);
    const rfRes = extractGdsiiRfSParameters(spiralLib);

    assert.equal(rfRes.points.length, 10);
    assert.equal(rfRes.z0Ohm, 50);
    assert.ok(rfRes.rDcOhm > 0, `expected positive DC resistance, got ${rfRes.rDcOhm}`);
    assert.ok(rfRes.inductanceH > 0, `expected positive inductance, got ${rfRes.inductanceH}`);
    assert.ok(rfRes.capacitanceF > 0, `expected positive substrate capacitance, got ${rfRes.capacitanceF}`);

    // Skin effect increases R(f) with frequency, and passivity holds at every frequency
    let prevR = 0;
    for (const pt of rfRes.points) {
      assert.ok(pt.rOhm >= prevR - 1e-12, `expected monotonic skin-effect R(f): ${pt.rOhm} < ${prevR}`);
      prevR = pt.rOhm;

      const s11Mag2 = pt.s11.re * pt.s11.re + pt.s11.im * pt.s11.im;
      const s21Mag2 = pt.s21.re * pt.s21.re + pt.s21.im * pt.s21.im;
      assert.ok(
        s11Mag2 + s21Mag2 <= 1 + 1e-6,
        `passivity violated at ${pt.freqHz} Hz: |S11|^2 + |S21|^2 = ${s11Mag2 + s21Mag2}`,
      );
      assert.ok(Math.abs(pt.s12.re - pt.s21.re) < 1e-12);
      assert.ok(Math.abs(pt.s12.im - pt.s21.im) < 1e-12);
    }

    // Touchstone v1.1 header and data rows
    assert.ok(rfRes.touchstoneS2p.includes("# GHz S RI R 50"));
    const dataLines = rfRes.touchstoneS2p
      .trim()
      .split("\n")
      .filter((line) => line.length > 0 && !line.startsWith("!") && !line.startsWith("#"));
    assert.equal(dataLines.length, 10);
    for (const line of dataLines) {
      const cols = line.trim().split(/\s+/);
      assert.equal(cols.length, 9, `expected 9 Touchstone columns, got ${cols.length}: ${line}`);
      for (const col of cols) {
        assert.ok(Number.isFinite(Number(col)), `non-numeric Touchstone value: ${col}`);
      }
    }

    // Multi-turn spiral inductor exhibits greater inductance than a short straight trace
    const traceLib = parseGdsiiAscii(RF_SINGLE_TRACE_LAYOUT);
    const traceRf = extractGdsiiRfSParameters(traceLib);
    assert.ok(
      rfRes.inductanceH > traceRf.inductanceH,
      `expected spiral L (${rfRes.inductanceH}) > single trace L (${traceRf.inductanceH})`,
    );
  });

  it("simulates 2D TMz FDTD waveguide propagation with core confinement and SVG rendering", () => {
    const wgLib = parseGdsiiAscii(SILICON_WAVEGUIDE_LAYOUT);
    const wgRes = simulateGdsiiWaveguide2d(wgLib, {
      gridCols: 64,
      gridRows: 48,
      nCore: 3.48,
      nClad: 1.44,
      wavelengthNm: 1550,
      steps: 120,
    });

    assert.equal(wgRes.gridCols, 64);
    assert.equal(wgRes.gridRows, 48);
    assert.equal(wgRes.intensityGrid.length, 64 * 48);
    assert.ok(wgRes.maxIntensity > 0, `expected non-zero optical intensity, got ${wgRes.maxIntensity}`);
    for (let i = 0; i < wgRes.intensityGrid.length; i++) {
      assert.ok(Number.isFinite(wgRes.ezGrid[i]!), `non-finite Ez at cell ${i}`);
      assert.ok(Number.isFinite(wgRes.intensityGrid[i]!), `non-finite intensity at cell ${i}`);
      assert.ok(wgRes.intensityGrid[i]! >= 0);
    }

    assert.ok(
      wgRes.coreConfinementRatio > 0.4,
      `expected strong optical confinement in Si core, got ${wgRes.coreConfinementRatio}`,
    );
    assert.ok(
      wgRes.transmissionRatio > 0.05,
      `expected positive waveguide transmission, got ${wgRes.transmissionRatio}`,
    );

    // Gapped waveguide should transmit less optical power into the downstream core than continuous waveguide
    const wgSteady = simulateGdsiiWaveguide2d(wgLib, {
      gridCols: 64,
      gridRows: 48,
      nCore: 3.48,
      nClad: 1.44,
      wavelengthNm: 1550,
      steps: 200,
    });
    const gapLib = parseGdsiiAscii(GAPPED_WAVEGUIDE_LAYOUT);
    const gapRes = simulateGdsiiWaveguide2d(gapLib, {
      gridCols: 64,
      gridRows: 48,
      nCore: 3.48,
      nClad: 1.44,
      wavelengthNm: 1550,
      steps: 200,
    });
    assert.ok(
      gapRes.transmissionRatio < wgSteady.transmissionRatio,
      `expected gapped waveguide transmission (${gapRes.transmissionRatio}) < continuous (${wgSteady.transmissionRatio})`,
    );

    const svg = renderWaveguideFieldSvg(wgRes);
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes("</svg>"));
    assert.ok(svg.includes('data-layer="waveguide-field"'));
    assert.ok(svg.includes('data-layer="waveguide-core-outline"'));
  });
});
