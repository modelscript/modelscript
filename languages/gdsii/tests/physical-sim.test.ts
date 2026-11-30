// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseGdsiiAscii } from "../src/parser/gdt-parser.js";
import { renderIrDropHeatmapSvg, solveGdsiiIrDrop } from "../src/render/ir-drop.js";
import { fft1d, fft2d, ifft2d, renderLithographySvg, simulateGdsiiLithography } from "../src/render/lithography.js";

const PDN_GRID_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME PDN_TEST
UNITS 1e-3 1e-9

BGNSTR
STRNAME PDN_TOP
  # Horizontal METAL1 (layer 5) power rails
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 0  20000: 0  20000: 2000  0: 2000  0: 0
  ENDEL
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 18000  20000: 18000  20000: 20000  0: 20000  0: 18000
  ENDEL
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 9000  20000: 9000  20000: 11000  0: 11000  0: 9000
  ENDEL
  # Vertical METAL2 (layer 7) power straps bridging the rails
  BOUNDARY
  LAYER 7
  DATATYPE 0
  XY 0: 0  2000: 0  2000: 20000  0: 20000  0: 0
  ENDEL
  BOUNDARY
  LAYER 7
  DATATYPE 0
  XY 9000: 0  11000: 0  11000: 20000  9000: 20000  9000: 0
  ENDEL
  BOUNDARY
  LAYER 7
  DATATYPE 0
  XY 18000: 0  20000: 0  20000: 20000  18000: 20000  18000: 0
  ENDEL
ENDSTR
ENDLIB
`;

const PDN_WITH_FLOATING_ISLAND = `
HEADER 600
BGNLIB
LIBNAME PDN_ISLAND
UNITS 1e-3 1e-9

BGNSTR
STRNAME PDN_ISLAND_TOP
  # Connected rail on METAL1
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 0  10000: 0  10000: 2000  0: 2000  0: 0
  ENDEL
  # Disconnected floating island on METAL1
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 4000: 6000  6000: 6000  6000: 8000  4000: 8000  4000: 6000
  ENDEL
ENDSTR
ENDLIB
`;

const POLY_WIDE_LINES_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME POLY_WIDE
UNITS 1e-3 1e-9

BGNSTR
STRNAME POLY_WIDE_TOP
  # Three 400nm wide POLY (layer 3) lines separated by 400nm spaces (800nm pitch >> 193nm cutoff)
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 0: 0  400: 0  400: 2000  0: 2000  0: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 800: 0  1200: 0  1200: 2000  800: 2000  800: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 1600: 0  2000: 0  2000: 2000  1600: 2000  1600: 0
  ENDEL
ENDSTR
ENDLIB
`;

const POLY_DENSE_SUBWAVELENGTH_PINCH_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME POLY_DENSE_PINCH
UNITS 1e-3 1e-9

BGNSTR
STRNAME POLY_DENSE_PINCH_TOP
  # Five 50nm wide POLY (layer 3) lines with 50nm spaces (100nm pitch < 141.9nm 193nm/0.85NA cutoff)
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 0: 0  50: 0  50: 1000  0: 1000  0: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 100: 0  150: 0  150: 1000  100: 1000  100: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 200: 0  250: 0  250: 1000  200: 1000  200: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 300: 0  350: 0  350: 1000  300: 1000  300: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 400: 0  450: 0  450: 1000  400: 1000  400: 0
  ENDEL
ENDSTR
ENDLIB
`;

const POLY_DENSE_SUBWAVELENGTH_BRIDGE_LAYOUT = `
HEADER 600
BGNLIB
LIBNAME POLY_DENSE_BRIDGE
UNITS 1e-3 1e-9

BGNSTR
STRNAME POLY_DENSE_BRIDGE_TOP
  # Five 75nm wide POLY lines with 25nm spaces (100nm pitch, 75% bright -> bridges across dark gaps)
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 0: 0  75: 0  75: 1000  0: 1000  0: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 100: 0  175: 0  175: 1000  100: 1000  100: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 200: 0  275: 0  275: 1000  200: 1000  200: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 300: 0  375: 0  375: 1000  300: 1000  300: 0
  ENDEL
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 400: 0  475: 0  475: 1000  400: 1000  400: 0
  ENDEL
ENDSTR
ENDLIB
`;

describe("GDSII PDN IR-Drop Solver & 2D FFT Computational Lithography", () => {
  it("solves DC IR drop on a METAL1/METAL2 PDN grid with linear current scaling and SVG output", () => {
    const lib = parseGdsiiAscii(PDN_GRID_LAYOUT);
    const vdd = 1.8;

    const res1 = solveGdsiiIrDrop(lib, {
      cols: 40,
      rows: 40,
      vddVolts: vdd,
      totalCurrentA: 0.01,
      padLocations: [
        [0, 0],
        [1, 1],
      ],
    });

    assert.equal(res1.converged, true);
    assert.ok(res1.occupiedCellCount > 0);
    assert.equal(res1.padCellCount, 2);
    assert.equal(res1.disconnectedCellCount, 0);
    assert.ok(res1.maxResidualVolts < 1e-5, `residual too high: ${res1.maxResidualVolts}`);

    let checkedPad = 0;
    let checkedNonPad = 0;
    for (let i = 0; i < res1.cols * res1.rows; i++) {
      if (res1.padMask[i] === 1) {
        assert.ok(Math.abs(res1.voltageGrid[i]! - vdd) < 1e-12);
        assert.ok(Math.abs(res1.irDropGrid[i]!) < 1e-12);
        checkedPad++;
      } else if (res1.connectedMask[i] === 1) {
        assert.ok(res1.voltageGrid[i]! < vdd, `expected V < VDD at cell ${i}, got ${res1.voltageGrid[i]}`);
        assert.ok(res1.irDropGrid[i]! > 0);
        checkedNonPad++;
      }
    }
    assert.equal(checkedPad, 2);
    assert.ok(checkedNonPad > 10);
    assert.ok(res1.maxIrDropVolts > 0);
    assert.ok(res1.maxIrDropPercent > 0);
    assert.ok(res1.avgIrDropVolts > 0);
    assert.ok(res1.maxCurrentDensityAPerUm2 > 0);

    // Doubling total current should double maxIrDropVolts and maxCurrentDensityAPerUm2 (Ohmic linearity)
    const res2 = solveGdsiiIrDrop(lib, {
      cols: 40,
      rows: 40,
      vddVolts: vdd,
      totalCurrentA: 0.02,
      padLocations: [
        [0, 0],
        [1, 1],
      ],
    });
    assert.equal(res2.converged, true);
    const ratioDrop = res2.maxIrDropVolts / res1.maxIrDropVolts;
    assert.ok(Math.abs(ratioDrop - 2.0) < 1e-4, `expected 2.0x IR drop scaling, got ${ratioDrop}`);
    const ratioJ = res2.maxCurrentDensityAPerUm2 / res1.maxCurrentDensityAPerUm2;
    assert.ok(Math.abs(ratioJ - 2.0) < 1e-4, `expected 2.0x J scaling, got ${ratioJ}`);

    const svg = renderIrDropHeatmapSvg(res1);
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes("</svg>"));
    assert.ok(svg.includes('data-layer="ir-drop-cells"'));
    assert.ok(svg.includes("Peak:"));
  });

  it("handles disconnected metal islands in solveGdsiiIrDrop without diverging", () => {
    const lib = parseGdsiiAscii(PDN_WITH_FLOATING_ISLAND);
    const res = solveGdsiiIrDrop(lib, {
      cols: 32,
      rows: 32,
      padLocations: [[0, 0]],
      totalCurrentA: 0.01,
    });

    assert.equal(res.converged, true);
    assert.ok(res.disconnectedCellCount > 0);
    assert.ok(res.maxIrDropVolts > 0);
    for (let i = 0; i < res.voltageGrid.length; i++) {
      assert.ok(Number.isFinite(res.voltageGrid[i]!));
      assert.ok(Number.isFinite(res.irDropGrid[i]!));
      assert.ok(Number.isFinite(res.currentDensityGrid[i]!));
    }
  });

  it("computes exact 1D and 2D radix-2 FFT / IFFT roundtrips and Parseval energy", () => {
    const n = 16;
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    let energyTime = 0;
    for (let i = 0; i < n; i++) {
      re[i] = Math.sin((2 * Math.PI * 3 * i) / n) + 0.5 * Math.cos((2 * Math.PI * 5 * i) / n);
      im[i] = i % 3 === 0 ? 0.25 : -0.1;
      energyTime += re[i]! * re[i]! + im[i]! * im[i]!;
    }
    const origRe = new Float64Array(re);
    const origIm = new Float64Array(im);

    fft1d(re, im, false);
    let energyFreq = 0;
    for (let i = 0; i < n; i++) {
      energyFreq += re[i]! * re[i]! + im[i]! * im[i]!;
    }
    assert.ok(Math.abs(energyFreq / n - energyTime) < 1e-10);

    fft1d(re, im, true);
    for (let i = 0; i < n; i++) {
      assert.ok(Math.abs(re[i]! - origRe[i]!) < 1e-11);
      assert.ok(Math.abs(im[i]! - origIm[i]!) < 1e-11);
    }

    const w = 16;
    const h = 16;
    const re2 = new Float64Array(w * h);
    const im2 = new Float64Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        re2[idx] = Math.cos((2 * Math.PI * 2 * x) / w) * Math.sin((2 * Math.PI * 3 * y) / h);
        im2[idx] = (x - y) * 0.02;
      }
    }
    const origRe2 = new Float64Array(re2);
    const origIm2 = new Float64Array(im2);

    fft2d(re2, im2, w, h);
    ifft2d(re2, im2, w, h);
    for (let i = 0; i < w * h; i++) {
      assert.ok(Math.abs(re2[i]! - origRe2[i]!) < 1e-11);
      assert.ok(Math.abs(im2[i]! - origIm2[i]!) < 1e-11);
    }
  });

  it("simulates 193nm lithography: wide POLY lines print cleanly while sub-wavelength pitches blur/hotspot", () => {
    const wideLib = parseGdsiiAscii(POLY_WIDE_LINES_LAYOUT);
    const wideRes = simulateGdsiiLithography(wideLib, {
      gridSize: 128,
      wavelengthNm: 193,
      na: 0.85,
      sigma: 0.6,
      resistThreshold: 0.3,
    });

    assert.deepEqual(wideRes.layers, [3]);
    assert.equal(wideRes.aerialImage.length, 128 * 128);
    for (let i = 0; i < wideRes.aerialImage.length; i++) {
      const val = wideRes.aerialImage[i]!;
      assert.ok(val >= 0 && val <= 1, `aerialImage[${i}] out of [0, 1]: ${val}`);
    }
    assert.ok(wideRes.contrast > 0.75, `expected high contrast for wide features, got ${wideRes.contrast}`);
    assert.ok(wideRes.nils > 0.5, `expected positive NILS, got ${wideRes.nils}`);
    assert.equal(
      wideRes.hotspots.length,
      0,
      `expected zero hotspots on wide features, got ${JSON.stringify(wideRes.hotspots)}`,
    );

    // Sub-wavelength 50nm lines / 50nm spaces (100nm pitch < 141.9nm cutoff) fails to resolve -> pinching hotspots
    const densePinchLib = parseGdsiiAscii(POLY_DENSE_SUBWAVELENGTH_PINCH_LAYOUT);
    const densePinchRes = simulateGdsiiLithography(densePinchLib, {
      gridSize: 128,
      wavelengthNm: 193,
      na: 0.85,
      sigma: 0.6,
      resistThreshold: 0.3,
    });
    for (let i = 0; i < densePinchRes.aerialImage.length; i++) {
      const val = densePinchRes.aerialImage[i]!;
      assert.ok(val >= 0 && val <= 1);
    }
    assert.ok(
      densePinchRes.contrast < wideRes.contrast,
      `expected lower contrast on dense sub-wavelength pitch (${densePinchRes.contrast} vs ${wideRes.contrast})`,
    );
    assert.ok(densePinchRes.pinchingHotspotCount > 0, "expected pinching hotspots on 100nm pitch 50% duty grating");
    assert.ok(densePinchRes.hotspots.length > 0);

    // Sub-wavelength 75nm lines / 25nm spaces (100nm pitch, 75% bright) -> bridging hotspots
    const denseBridgeLib = parseGdsiiAscii(POLY_DENSE_SUBWAVELENGTH_BRIDGE_LAYOUT);
    const denseBridgeRes = simulateGdsiiLithography(denseBridgeLib, {
      gridSize: 128,
      wavelengthNm: 193,
      na: 0.85,
      sigma: 0.6,
      resistThreshold: 0.3,
    });
    assert.ok(denseBridgeRes.bridgingHotspotCount > 0, "expected bridging hotspots on 100nm pitch 75% duty grating");

    // Defocus degrades NILS on wide features
    const defocusedRes = simulateGdsiiLithography(wideLib, {
      gridSize: 128,
      wavelengthNm: 193,
      na: 0.85,
      sigma: 0.6,
      defocusNm: 350,
      resistThreshold: 0.3,
    });
    assert.ok(
      defocusedRes.nils < wideRes.nils,
      `expected defocus to degrade NILS (${defocusedRes.nils} vs ${wideRes.nils})`,
    );

    const svg = renderLithographySvg(denseBridgeRes);
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.includes("</svg>"));
    assert.ok(svg.includes('data-layer="aerial-intensity"'));
    assert.ok(svg.includes('data-layer="ideal-mask-contour"'));
    assert.ok(svg.includes('data-layer="resist-contour"'));
    assert.ok(svg.includes('data-layer="hotspots"'));
  });
});
