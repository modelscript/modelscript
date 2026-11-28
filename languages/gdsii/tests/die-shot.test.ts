// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeGdsiiBinary, encodeGdsiiBinary } from "../src/parser/binary-stream.js";
import { parseGdsiiAscii } from "../src/parser/gdt-parser.js";
import {
  encodeRgbaToPng,
  gdsiiToDieShotDataUrl,
  gdsiiToDieShotPng,
  renderGdsiiDieShot,
  rgbaToPngDataUrl,
} from "../src/render/index.js";
import type { GdsiiElement, GdsiiLibrary } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRAM_4X4_PATH = path.resolve(__dirname, "../examples/05-sram-4x4-subarray/sram_4x4.gds");

function buildSyntheticSocLibrary(): GdsiiLibrary {
  const padElements: GdsiiElement[] = [
    {
      kind: "boundary",
      layer: 12,
      datatype: 0,
      xy: [
        { x: 0, y: 0 },
        { x: 60000, y: 0 },
        { x: 60000, y: 60000 },
        { x: 0, y: 60000 },
        { x: 0, y: 0 },
      ],
    },
    {
      kind: "boundary",
      layer: 11,
      datatype: 0,
      xy: [
        { x: 6000, y: 6000 },
        { x: 54000, y: 6000 },
        { x: 54000, y: 54000 },
        { x: 6000, y: 54000 },
        { x: 6000, y: 6000 },
      ],
    },
  ];

  const bitcellElements: GdsiiElement[] = [
    {
      kind: "boundary",
      layer: 1,
      datatype: 0,
      xy: [
        { x: 0, y: 0 },
        { x: 2000, y: 0 },
        { x: 2000, y: 1800 },
        { x: 0, y: 1800 },
        { x: 0, y: 0 },
      ],
    },
    {
      kind: "boundary",
      layer: 2,
      datatype: 0,
      xy: [
        { x: 200, y: 200 },
        { x: 1800, y: 200 },
        { x: 1800, y: 1600 },
        { x: 200, y: 1600 },
        { x: 200, y: 200 },
      ],
    },
    {
      kind: "boundary",
      layer: 3,
      datatype: 0,
      xy: [
        { x: 750, y: 100 },
        { x: 1150, y: 100 },
        { x: 1150, y: 1700 },
        { x: 750, y: 1700 },
        { x: 750, y: 100 },
      ],
    },
    {
      kind: "boundary",
      layer: 5,
      datatype: 0,
      xy: [
        { x: 100, y: 600 },
        { x: 1900, y: 600 },
        { x: 1900, y: 1100 },
        { x: 100, y: 1100 },
        { x: 100, y: 600 },
      ],
    },
    {
      kind: "boundary",
      layer: 7,
      datatype: 0,
      xy: [
        { x: 600, y: 100 },
        { x: 1300, y: 100 },
        { x: 1300, y: 1700 },
        { x: 600, y: 1700 },
        { x: 600, y: 100 },
      ],
    },
  ];

  const topElements: GdsiiElement[] = [
    // Perimeter seal ring (Metal4)
    {
      kind: "path",
      layer: 11,
      datatype: 0,
      pathtype: 2,
      width: 12000,
      xy: [
        { x: 20000, y: 20000 },
        { x: 980000, y: 20000 },
        { x: 980000, y: 980000 },
        { x: 20000, y: 980000 },
        { x: 20000, y: 20000 },
      ],
    },
    // Dense 64x64 SRAM macro exercising sub-pixel AREF LOD fast path
    {
      kind: "aref",
      sname: "BITCELL",
      columns: 64,
      rows: 64,
      xy: [
        { x: 140000, y: 160000 },
        { x: 460000, y: 160000 },
        { x: 140000, y: 480000 },
      ],
    },
    // Logic standard-cell cluster (rotated 45 deg SREF)
    {
      kind: "aref",
      sname: "BITCELL",
      columns: 12,
      rows: 8,
      xy: [
        { x: 540000, y: 200000 },
        { x: 840000, y: 200000 },
        { x: 540000, y: 500000 },
      ],
    },
    // Diagonal bus (Metal3) to verify general polygon rasterization
    {
      kind: "path",
      layer: 9,
      datatype: 0,
      pathtype: 1,
      width: 10000,
      xy: [
        { x: 480000, y: 520000 },
        { x: 760000, y: 800000 },
      ],
    },
  ];

  // Perimeter bond pads (10 per side)
  for (let i = 0; i < 8; i++) {
    const coord = 120000 + i * 95000;
    topElements.push(
      { kind: "sref", sname: "IO_PAD", xy: { x: coord, y: 40000 } },
      { kind: "sref", sname: "IO_PAD", xy: { x: coord, y: 900000 } },
      { kind: "sref", sname: "IO_PAD", xy: { x: 40000, y: coord } },
      { kind: "sref", sname: "IO_PAD", xy: { x: 900000, y: coord } },
    );
  }

  return {
    version: 600,
    name: "SYNTH_SOC",
    units: { dbUnitInUserUnits: 1e-3, dbUnitInMeters: 1e-9 },
    structures: [
      { name: "IO_PAD", elements: padElements },
      { name: "BITCELL", elements: bitcellElements },
      { name: "SOC_TOP", elements: topElements },
    ],
  };
}

describe("GDSII Photorealistic Die-Shot Renderer & PNG Encoder", () => {
  it("encodes a valid PNG binary and base64 data URL from RGBA buffers", () => {
    const w = 16;
    const h = 12;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = (i * 11) & 0xff;
      rgba[i * 4 + 1] = (i * 23) & 0xff;
      rgba[i * 4 + 2] = (i * 37) & 0xff;
      rgba[i * 4 + 3] = 255;
    }

    const png = encodeRgbaToPng(rgba, w, h);
    // PNG magic signature
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    // IHDR chunk at offset 8
    const ihdrType = String.fromCharCode(png[12]!, png[13]!, png[14]!, png[15]!);
    assert.equal(ihdrType, "IHDR");
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    assert.equal(view.getUint32(16, false), w);
    assert.equal(view.getUint32(20, false), h);
    assert.equal(png[24], 8); // 8-bit depth
    assert.equal(png[25], 6); // RGBA color type

    // Trailing IEND chunk
    const iendType = String.fromCharCode(
      png[png.length - 8]!,
      png[png.length - 7]!,
      png[png.length - 6]!,
      png[png.length - 5]!,
    );
    assert.equal(iendType, "IEND");

    const dataUrl = rgbaToPngDataUrl(rgba, w, h);
    assert.ok(dataUrl.startsWith("data:image/png;base64,"));
  });

  it("renders the 4x4 SRAM subarray example with multi-layer CMOS optics and bevels", () => {
    const text = fs.readFileSync(SRAM_4X4_PATH, "utf-8");
    const lib = parseGdsiiAscii(text);
    const result = renderGdsiiDieShot(lib, { width: 256, height: 256 });

    assert.equal(result.width, 256);
    assert.equal(result.height, 256);
    assert.equal(result.rgba.length, 256 * 256 * 4);
    assert.equal(result.topStructure, "SRAM_4X4_TOP");
    assert.ok(result.layersRendered.includes(1));
    assert.ok(result.layersRendered.includes(5));
    assert.ok(result.layersRendered.includes(7));
    assert.ok(result.polygonCount > 20);

    // Verify rich color variation (not blank or monochrome)
    let minLum = 255;
    let maxLum = 0;
    let colorSpreadSum = 0;
    for (let i = 0; i < result.rgba.length; i += 4) {
      const r = result.rgba[i]!;
      const g = result.rgba[i + 1]!;
      const b = result.rgba[i + 2]!;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
      colorSpreadSum += Math.abs(r - g) + Math.abs(g - b);
    }
    assert.ok(maxLum - minLum > 60, `Expected high dynamic contrast, got ${minLum}..${maxLum}`);
    assert.ok(colorSpreadSum > 10000, "Expected rich multi-hue optical interference colors");

    const png = gdsiiToDieShotPng(lib, { width: 128, height: 128 });
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    const url = gdsiiToDieShotDataUrl(lib, { width: 64, height: 64 });
    assert.ok(url.startsWith("data:image/png;base64,"));
  });

  it("supports optical-microscope, iridescent, darkfield, and grayscale SEM styles", () => {
    const lib = parseGdsiiAscii(fs.readFileSync(SRAM_4X4_PATH, "utf-8"));
    const opt = renderGdsiiDieShot(lib, { width: 128, height: 128, style: "optical-microscope" });
    const irid = renderGdsiiDieShot(lib, { width: 128, height: 128, style: "iridescent" });
    const dark = renderGdsiiDieShot(lib, { width: 128, height: 128, style: "darkfield" });
    const sem = renderGdsiiDieShot(lib, { width: 128, height: 128, style: "sem" });

    assert.notDeepEqual(opt.rgba, irid.rgba);
    assert.notDeepEqual(opt.rgba, dark.rgba);
    assert.notDeepEqual(opt.rgba, sem.rgba);

    // SEM output should be strictly grayscale (R === G === B)
    for (let i = 0; i < sem.rgba.length; i += 4) {
      assert.equal(sem.rgba[i], sem.rgba[i + 1]);
      assert.equal(sem.rgba[i + 1], sem.rgba[i + 2]);
      assert.equal(sem.rgba[i + 3], 255);
    }
  });

  it("renders a full synthetic SoC with sub-pixel AREF LOD across binary round-trip", () => {
    const soc = buildSyntheticSocLibrary();
    const binary = encodeGdsiiBinary(soc);
    const decoded = decodeGdsiiBinary(binary);

    const rendered = renderGdsiiDieShot(decoded, { width: 320, height: 320 });
    assert.equal(rendered.topStructure, "SOC_TOP");
    assert.ok(rendered.subpixelPolygonCount > 1000, "Expected sub-pixel AREF LOD fast path to engage");
    assert.ok(rendered.renderTimeMs < 2000, `Render took too long: ${rendered.renderTimeMs}ms`);
    assert.ok(rendered.layersRendered.includes(12));
  });

  it("renders arbitrary PDK layer numbers via procedural optical material fallback", () => {
    const sky130Lib: GdsiiLibrary = {
      version: 600,
      name: "SKY130_TEST",
      units: { dbUnitInUserUnits: 1e-3, dbUnitInMeters: 1e-9 },
      structures: [
        {
          name: "CELL",
          elements: [
            {
              kind: "boundary",
              layer: 65,
              datatype: 20,
              xy: [
                { x: 0, y: 0 },
                { x: 1000, y: 0 },
                { x: 1000, y: 1000 },
                { x: 0, y: 1000 },
                { x: 0, y: 0 },
              ],
            },
            {
              kind: "boundary",
              layer: 68,
              datatype: 20,
              xy: [
                { x: 250, y: 250 },
                { x: 750, y: 250 },
                { x: 750, y: 750 },
                { x: 250, y: 750 },
                { x: 250, y: 250 },
              ],
            },
          ],
        },
      ],
    };

    const rendered = renderGdsiiDieShot(sky130Lib, { width: 128, height: 128 });
    assert.deepEqual(rendered.layersRendered, [65, 68]);
    assert.equal(rendered.polygonCount, 2);
  });
});
