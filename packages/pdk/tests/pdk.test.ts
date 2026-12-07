// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeBase64ToBytes } from "../src/decode.js";
import {
  GF180MCU_PDK_MANIFEST,
  IHP_SG13G2_PDK_MANIFEST,
  SKY130_PDK_MANIFEST,
  createBundledGf180McuPdkProvider,
  createBundledIhpSg13g2PdkProvider,
  createBundledSky130PdkProvider,
  createBundledSky130SramProvider,
  createGf180McuPdkProvider,
  createIhpSg13g2PdkProvider,
  createSky130PdkProvider,
} from "../src/index.js";

describe("@modelscript/pdk bundled integrity suite", () => {
  it("decodes base64 payloads cleanly across Node/Buffer and Web atob paths", () => {
    const sample = Buffer.from("MSPK-test-payload", "utf8").toString("base64");
    const decoded = decodeBase64ToBytes(sample);
    assert.strictEqual(Buffer.from(decoded).toString("utf8"), "MSPK-test-payload");
  });

  it("decodes bundled SKY130A standard cell PDK with valid manifest, footprints, timing, and GDS macros", async () => {
    assert.strictEqual(SKY130_PDK_MANIFEST.schemaVersion, 1);
    assert.strictEqual(SKY130_PDK_MANIFEST.id, "sky130A");
    assert.strictEqual(SKY130_PDK_MANIFEST.foundry, "SkyWater Technology");
    assert.strictEqual(SKY130_PDK_MANIFEST.nodeNm, 130);
    assert.strictEqual(SKY130_PDK_MANIFEST.license, "Apache-2.0");
    assert.ok(SKY130_PDK_MANIFEST.layers.length > 0, "SKY130A manifest must declare layers");
    assert.ok(SKY130_PDK_MANIFEST.tracks.length > 0, "SKY130A manifest must declare tracks");

    const provider = createBundledSky130PdkProvider();
    const manifest = await provider.getManifest();
    assert.strictEqual(manifest.schemaVersion, 1);
    assert.strictEqual(manifest.id, "sky130A");
    assert.strictEqual(manifest.nodeNm, 130);
    assert.ok(manifest.tracks.length >= 1);

    const track = manifest.tracks[0];
    assert.ok(track, "Expected primary track in bundled SKY130A manifest");
    assert.ok(track.corners.length >= 1, "Expected at least one timing corner");
    assert.ok(Object.keys(track.stdCellMap).length > 0, "Expected non-empty stdCellMap");

    const footprints = await provider.getFootprints(track.id);
    const cellNames = Object.keys(footprints.cells);
    assert.ok(cellNames.length > 0, "SKY130A footprints must contain cells");
    assert.ok(footprints.siteWidthDb > 0);
    assert.ok(footprints.rowHeightDb > 0);

    const sampleCellName = cellNames[0]!;
    const sampleFootprint = footprints.cells[sampleCellName]!;
    assert.ok(sampleFootprint.widthDb > 0);
    assert.ok(sampleFootprint.heightDb > 0);

    const timing = await provider.getCellTiming(track.id, track.corners[0]!.id, []);
    assert.ok(Object.keys(timing.cells).length > 0, "SKY130A bundled Liberty library must contain cells");

    const gdsMacros = await provider.getCellGdsMacros(track.id, []);
    assert.ok(Object.keys(gdsMacros).length > 0, "SKY130A bundled GDS macros must be non-empty");

    const stats = await provider.getCacheStats();
    assert.strictEqual(stats.backend, "memory");
    assert.ok(stats.cachedBytes > 0);
  });

  it("decodes bundled SKY130A OpenRAM SRAM hard macros with footprints, timing, and GDS", async () => {
    const provider = createBundledSky130SramProvider();
    const manifest = await provider.getManifest();
    assert.strictEqual(manifest.schemaVersion, 1);
    assert.strictEqual(manifest.id, "sky130A-sram");
    assert.strictEqual(manifest.nodeNm, 130);
    assert.ok(manifest.tracks.length >= 1);

    const track = manifest.tracks[0]!;
    const footprints = await provider.getFootprints(track.id);
    const cellNames = Object.keys(footprints.cells);
    assert.ok(cellNames.length > 0, "SKY130A SRAM footprints must be non-empty");

    const timing = await provider.getCellTiming(track.id, track.corners[0]!.id, []);
    assert.ok(Object.keys(timing.cells).length > 0, "SKY130A SRAM timing must be non-empty");

    const gdsMacros = await provider.getCellGdsMacros(track.id, []);
    assert.ok(Object.keys(gdsMacros).length > 0, "SKY130A SRAM GDS macros must be non-empty");
  });

  it("decodes bundled GF180MCU D PDK with valid manifest, footprints, timing, and GDS macros", async () => {
    assert.strictEqual(GF180MCU_PDK_MANIFEST.schemaVersion, 1);
    assert.strictEqual(GF180MCU_PDK_MANIFEST.id, "gf180mcuD");
    assert.strictEqual(GF180MCU_PDK_MANIFEST.foundry, "GlobalFoundries");
    assert.strictEqual(GF180MCU_PDK_MANIFEST.nodeNm, 180);
    assert.strictEqual(GF180MCU_PDK_MANIFEST.license, "Apache-2.0");

    const provider = createBundledGf180McuPdkProvider();
    const manifest = await provider.getManifest();
    assert.strictEqual(manifest.schemaVersion, 1);
    assert.strictEqual(manifest.id, "gf180mcuD");
    assert.strictEqual(manifest.nodeNm, 180);
    assert.ok(manifest.layers.length > 0);
    assert.ok(manifest.tracks.length >= 1);

    const track = manifest.tracks[0]!;
    assert.ok(track.corners.length >= 1);
    assert.ok(Object.keys(track.stdCellMap).length > 0);

    const footprints = await provider.getFootprints(track.id);
    assert.ok(Object.keys(footprints.cells).length > 0, "GF180MCU footprints must contain cells");

    const timing = await provider.getCellTiming(track.id, track.corners[0]!.id, []);
    assert.ok(Object.keys(timing.cells).length > 0, "GF180MCU timing must contain cells");

    const gdsMacros = await provider.getCellGdsMacros(track.id, []);
    assert.ok(Object.keys(gdsMacros).length > 0, "GF180MCU GDS macros must contain cells");
  });

  it("decodes bundled IHP SG13G2 PDK with valid manifest, footprints, timing, and GDS macros", async () => {
    assert.strictEqual(IHP_SG13G2_PDK_MANIFEST.schemaVersion, 1);
    assert.strictEqual(IHP_SG13G2_PDK_MANIFEST.id, "ihp-sg13g2");
    assert.strictEqual(IHP_SG13G2_PDK_MANIFEST.foundry, "IHP Microelectronics");
    assert.strictEqual(IHP_SG13G2_PDK_MANIFEST.nodeNm, 130);
    assert.strictEqual(IHP_SG13G2_PDK_MANIFEST.license, "Apache-2.0");

    const provider = createBundledIhpSg13g2PdkProvider();
    const manifest = await provider.getManifest();
    assert.strictEqual(manifest.schemaVersion, 1);
    assert.strictEqual(manifest.id, "ihp-sg13g2");
    assert.strictEqual(manifest.nodeNm, 130);
    assert.ok(manifest.layers.length > 0);
    assert.ok(manifest.tracks.length >= 1);

    const track = manifest.tracks[0]!;
    assert.ok(track.corners.length >= 1);
    assert.ok(Object.keys(track.stdCellMap).length > 0);

    const footprints = await provider.getFootprints(track.id);
    assert.ok(Object.keys(footprints.cells).length > 0, "IHP SG13G2 footprints must contain cells");

    const timing = await provider.getCellTiming(track.id, track.corners[0]!.id, []);
    assert.ok(Object.keys(timing.cells).length > 0, "IHP SG13G2 timing must contain cells");

    const gdsMacros = await provider.getCellGdsMacros(track.id, []);
    assert.ok(Object.keys(gdsMacros).length > 0, "IHP SG13G2 GDS macros must contain cells");
  });

  it("constructs HTTP streaming providers with manifest metadata and mirror overrides", async () => {
    const sky = createSky130PdkProvider({ mirrorUrl: "https://mirror.example.test/sky130" });
    const gf = createGf180McuPdkProvider({ mirrorUrl: "https://mirror.example.test/gf180" });
    const ihp = createIhpSg13g2PdkProvider({ mirrorUrl: "https://mirror.example.test/ihp" });

    assert.strictEqual((await sky.getManifest()).id, "sky130A");
    assert.strictEqual((await gf.getManifest()).id, "gf180mcuD");
    assert.strictEqual((await ihp.getManifest()).id, "ihp-sg13g2");
  });
});
