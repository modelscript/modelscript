// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SKY130A_STDCELL_MAP,
  compilePdkDirectory,
  decodeMspdkContainer,
  runRtlToGdsiiTapeoutWithPdk,
  type HttpRangePdkProvider,
  type MemoryPdkProvider,
  type PdkManifest,
} from "../src/pdk/index.js";
import {
  GF180MCU_BEOL_RULES,
  IHP_SG13G2_BEOL_RULES,
  SKY130A_BEOL_RULES,
  deriveBeolRulesFromPdk,
  legalizeBeolDetailedRouting,
  type PlacementResult,
} from "../src/pnr/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGES_DIR = path.resolve(HERE, "../..");

async function loadPdkBundle<T>(pkgDir: string): Promise<T> {
  const entry = path.join(PACKAGES_DIR, pkgDir, "dist", "src", "index.js");
  return (await import(pathToFileURL(entry).href)) as T;
}

interface Sky130Module {
  SKY130_PDK_MANIFEST: PdkManifest;
  createBundledSky130PdkProvider: () => MemoryPdkProvider;
  createBundledSky130SramProvider: () => MemoryPdkProvider;
  createSky130PdkProvider: () => HttpRangePdkProvider;
}

interface Gf180McuModule {
  GF180MCU_PDK_MANIFEST: PdkManifest;
  createBundledGf180McuPdkProvider: () => MemoryPdkProvider;
  createGf180McuPdkProvider: () => HttpRangePdkProvider;
}

interface IhpSg13g2Module {
  IHP_SG13G2_PDK_MANIFEST: PdkManifest;
  createBundledIhpSg13g2PdkProvider: () => MemoryPdkProvider;
  createIhpSg13g2PdkProvider: () => HttpRangePdkProvider;
}

describe("Multi-PDK & OpenRAM Expansion", () => {
  it("loads expanded Sky130 HD .mspdk with physical cells, multi-drive x1/x2/x4 cells, clean NLDM timing, and end-to-end tapeout", async () => {
    const { SKY130_PDK_MANIFEST, createBundledSky130PdkProvider, createSky130PdkProvider } =
      await loadPdkBundle<Sky130Module>("pdk-sky130");
    assert.equal(typeof createSky130PdkProvider, "function");
    assert.equal(SKY130_PDK_MANIFEST.id, "sky130A");

    // Preserve all existing 23 foundry cell mappings (26 canonical keys) in SKY130A_STDCELL_MAP
    const expectedKeys = [
      "TIELO",
      "TIEHI",
      "INV_X1",
      "INV_X2",
      "BUF_X1",
      "BUF_X2",
      "BUF_X4",
      "AND2_X1",
      "NAND2_X1",
      "OR2_X1",
      "NOR2_X1",
      "AND3_X1",
      "NAND3_X1",
      "OR3_X1",
      "NOR3_X1",
      "XOR2_X1",
      "XNOR2_X1",
      "MUX2_X1",
      "AOI21_X1",
      "OAI21_X1",
      "DFF_X1",
      "DFFR_X1",
      "SRAM_1RW",
      "PLA_ROM",
      "FILL_X1",
      "IO_PAD",
    ] as const;
    for (const key of expectedKeys) {
      assert.ok(SKY130A_STDCELL_MAP[key]?.foundryCell, `Missing SKY130A_STDCELL_MAP key '${key}'`);
    }

    const assetPath = path.join(PACKAGES_DIR, "pdk-sky130/assets/sky130A-hd.mspdk");
    const assetBytes = fs.readFileSync(assetPath);
    assert.ok(
      assetBytes.byteLength > 200_000 && assetBytes.byteLength < 3_000_000,
      `Unexpected HD bundle size: ${assetBytes.byteLength}`,
    );

    const provider = createBundledSky130PdkProvider();
    const manifest = await provider.getManifest();
    const track = manifest.tracks[0]!;
    assert.equal(track.id, "sky130_fd_sc_hd");
    assert.equal(track.macroKind, "stdcell");

    const fp = await provider.getFootprints(track.id);
    const cellNames = Object.keys(fp.cells);
    assert.ok(cellNames.length >= 120, `Expected >= 120 Sky130 HD cells, got ${cellNames.length}`);

    // Physical cells
    const requiredPhysical = [
      "sky130_fd_sc_hd__fill_1",
      "sky130_fd_sc_hd__fill_2",
      "sky130_fd_sc_hd__fill_4",
      "sky130_fd_sc_hd__fill_8",
      "sky130_fd_sc_hd__decap_3",
      "sky130_fd_sc_hd__decap_4",
      "sky130_fd_sc_hd__decap_8",
      "sky130_fd_sc_hd__diode_2",
      "sky130_fd_sc_hd__tapvpwrvgnd_1",
      "sky130_fd_sc_hd__conb_1",
      "sky130_fd_sc_hd__clkbuf_1",
      "sky130_fd_sc_hd__clkbuf_2",
      "sky130_fd_sc_hd__clkbuf_4",
    ];
    for (const cell of requiredPhysical) {
      assert.ok(fp.cells[cell], `Missing physical cell '${cell}' in .mslef`);
    }
    assert.ok(track.physicalCells?.fill.includes("sky130_fd_sc_hd__fill_8"));
    assert.ok(track.physicalCells?.decap.includes("sky130_fd_sc_hd__decap_8"));
    assert.ok(track.physicalCells?.diode.includes("sky130_fd_sc_hd__diode_2"));
    assert.ok(track.physicalCells?.tap.includes("sky130_fd_sc_hd__tapvpwrvgnd_1"));
    assert.ok(track.physicalCells?.tie.includes("sky130_fd_sc_hd__conb_1"));
    assert.ok(track.physicalCells?.clkbuf.includes("sky130_fd_sc_hd__clkbuf_4"));

    // Multi-drive-strength x1/x2/x4 cells
    for (const stem of [
      "inv",
      "buf",
      "clkbuf",
      "and2",
      "nand2",
      "or2",
      "nor2",
      "xor2",
      "xnor2",
      "mux2",
      "dfxtp",
      "dfrtp",
    ]) {
      for (const drv of ["1", "2", "4"]) {
        const name = `sky130_fd_sc_hd__${stem}_${drv}`;
        assert.ok(fp.cells[name], `Missing multi-drive cell '${name}'`);
      }
    }
    assert.equal(track.multiDriveMap?.["NAND2"]?.x4?.foundryCell, "sky130_fd_sc_hd__nand2_4");
    assert.equal(track.multiDriveMap?.["DFF"]?.x2?.foundryCell, "sky130_fd_sc_hd__dfxtp_2");

    // Clean Liberty NLDM parsing (fF units, directions, clock flag, setup/hold tables)
    const cornerId = track.corners[0]!.id;
    const timingLib = await provider.getCellTiming(track.id, cornerId, [
      "sky130_fd_sc_hd__nand2_1",
      "sky130_fd_sc_hd__nand2_4",
      "sky130_fd_sc_hd__dfxtp_1",
    ]);
    const nand1 = timingLib.cells["sky130_fd_sc_hd__nand2_1"]!;
    assert.equal(nand1.pins["Y"]?.direction, "output");
    assert.ok((nand1.pins["A"]?.capacitanceFf ?? 0) > 1.0, "Expected input pin capacitance scaled to fF");
    assert.ok((nand1.pins["Y"]?.timings[0]?.cellRise?.index2[0] ?? 0) >= 0.4, "Expected NLDM index2 scaled to fF");
    const dff1 = timingLib.cells["sky130_fd_sc_hd__dfxtp_1"]!;
    assert.equal(dff1.pins["CLK"]?.isClock, true);
    assert.ok(
      dff1.pins["D"]?.timings.some((t) => Boolean(t.setupRising)),
      "Expected DFF setup_rising constraint",
    );
    assert.ok(
      dff1.pins["D"]?.timings.some((t) => Boolean(t.holdRising)),
      "Expected DFF hold_rising constraint",
    );

    // GDS structures for physical + multi-drive cells
    const gdsMap = await provider.getCellGdsMacros(track.id, [
      "sky130_fd_sc_hd__fill_8",
      "sky130_fd_sc_hd__decap_4",
      "sky130_fd_sc_hd__diode_2",
      "sky130_fd_sc_hd__clkbuf_4",
      "sky130_fd_sc_hd__nand2_4",
    ]);
    assert.equal(Object.keys(gdsMap).length, 5);

    // End-to-end offline tapeout
    const verilog =
      "module sky_alu(input clk, input rst, input a, input b, output reg y, output reg z); always @(posedge clk) if (rst) begin y <= 0; z <= 0; end else begin y <= a ^ b; z <= a & b; end endmodule\n";
    const tapeRes = await runRtlToGdsiiTapeoutWithPdk(verilog, provider, {
      verifyLec: true,
      techProfile: "classic",
      padlessMacro: true,
      utilization: 0.35,
    });
    assert.equal(tapeRes.pdkId, "sky130A");
    assert.equal(tapeRes.tapeout.lec?.equivalent, true);
    assert.equal(tapeRes.tapeout.routing.fallbackNetCount, 0);
    assert.ok(Number.isFinite(tapeRes.sta.wnsNs));
  });

  it("loads bundled Sky130 OpenRAM SRAM hard macros with dimensions, pin geometries, and OBS blockage halos", async () => {
    const { createBundledSky130SramProvider } = await loadPdkBundle<Sky130Module>("pdk-sky130");
    const sramAssetPath = path.join(PACKAGES_DIR, "pdk-sky130/assets/sky130A-sram.mspdk");
    assert.ok(fs.existsSync(sramAssetPath), "Expected assets/sky130A-sram.mspdk to exist");
    const sramBytes = fs.readFileSync(sramAssetPath);
    const decoded = decodeMspdkContainer(sramBytes);
    assert.equal(decoded.manifest.tracks[0]?.macroKind, "sram");

    const sramProv = createBundledSky130SramProvider();
    const manifest = await sramProv.getManifest();
    const track = manifest.tracks[0]!;
    assert.equal(track.id, "sky130_sram_macros");
    assert.equal(track.macroKind, "sram");

    const expectedSrams = [
      { name: "sky130_sram_1kbyte_1rw1r_32x256_8", wUm: 479.78, hUm: 397.5, minPins: 120, minObs: 190 },
      { name: "sky130_sram_1kbyte_1rw1r_8x1024_8", wUm: 455.3, hUm: 446.46, minPins: 50, minObs: 130 },
      { name: "sky130_sram_2kbyte_1rw1r_32x512_8", wUm: 683.1, hUm: 416.54, minPins: 120, minObs: 200 },
    ];

    const fp = await sramProv.getFootprints(track.id);
    const lib = await sramProv.getCellTiming(
      track.id,
      track.corners[0]!.id,
      expectedSrams.map((s) => s.name),
    );
    const gdsMacros = await sramProv.getCellGdsMacros(
      track.id,
      expectedSrams.map((s) => s.name),
    );

    for (const spec of expectedSrams) {
      const fpCell = fp.cells[spec.name]!;
      assert.ok(fpCell, `Missing SRAM footprint '${spec.name}'`);
      assert.equal(fpCell.widthDb, Math.round(spec.wUm * 1000));
      assert.equal(fpCell.heightDb, Math.round(spec.hUm * 1000));
      assert.ok(Object.keys(fpCell.pins).length >= spec.minPins);
      assert.ok(fpCell.pins["clk0"], `Expected clk0 pin on ${spec.name}`);
      assert.ok(fpCell.pins["din0[0]"], `Expected bus pin din0[0] on ${spec.name}`);
      assert.ok(fpCell.pins["dout0[0]"], `Expected bus pin dout0[0] on ${spec.name}`);

      const hm = track.hardMacros?.[spec.name];
      assert.ok(hm, `Missing hardMacros metadata for '${spec.name}'`);
      assert.equal(hm.className, "BLOCK");
      assert.ok(Math.abs(hm.widthUm - spec.wUm) < 0.01);
      assert.ok(Math.abs(hm.heightUm - spec.hUm) < 0.01);
      assert.ok(hm.pins["din0[0]"]?.rects.length, `Expected pin rects on din0[0] of ${spec.name}`);
      assert.ok(hm.obstructions.length >= spec.minObs, `Expected OBS obstructions >= ${spec.minObs}`);
      assert.ok(hm.obsBoundsByLayer?.["met1"], `Expected met1 OBS halo on ${spec.name}`);
      assert.ok(hm.obsBoundsByLayer?.["met4"], `Expected met4 OBS halo on ${spec.name}`);

      const libCell = lib.cells[spec.name]!;
      assert.ok(libCell, `Missing SRAM Liberty cell '${spec.name}'`);
      assert.equal(libCell.pins["clk0"]?.isClock, true);
      assert.ok(libCell.pins["din0"], `Expected bus pin din0 in Liberty for ${spec.name}`);
      assert.equal(libCell.pins["dout0"]?.direction, "output");

      const gds = gdsMacros[spec.name]!;
      assert.ok(gds && gds.elements.length > 50, `Expected self-contained GDS for ${spec.name}`);
      assert.equal(
        gds.elements.some((e) => e.kind === "sref" || e.kind === "aref"),
        false,
        `Expected compact self-contained hard macro GDS without dangling SREFs for ${spec.name}`,
      );
    }

    // Verify compilePdkDirectory directly supports macroKind: "sram" with LEF OBS + Liberty + GDS
    const tmpIn = path.join(HERE, ".tmp-sram-compile-in");
    const tmpOut = path.join(HERE, ".tmp-sram-compile-out");
    try {
      const trIn = path.join(tmpIn, "tracks", "sky130_sram_macros");
      fs.mkdirSync(trIn, { recursive: true });
      fs.writeFileSync(
        path.join(trIn, "test_sram.lef"),
        [
          "UNITS DATABASE MICRONS 1000 ; END UNITS",
          "MACRO sky130_sram_1kbyte_1rw1r_32x256_8",
          "  CLASS BLOCK ;",
          "  SIZE 479.78 BY 397.5 ;",
          "  PIN clk0",
          "    DIRECTION INPUT ;",
          "    PORT",
          "      LAYER met4 ;",
          "      RECT 29.24 0.0 29.62 1.06 ;",
          "    END",
          "  END clk0",
          "  PIN din0[0]",
          "    DIRECTION INPUT ;",
          "    PORT",
          "      LAYER met4 ;",
          "      RECT 106.76 0.0 107.14 1.06 ;",
          "    END",
          "  END din0[0]",
          "  OBS",
          "    LAYER met3 ;",
          "    RECT 1.66 82.36 478.12 381.56 ;",
          "  END",
          "END sky130_sram_1kbyte_1rw1r_32x256_8",
        ].join("\n"),
      );
      const compiled = await compilePdkDirectory({
        inputDir: tmpIn,
        outputDir: tmpOut,
        pdkId: "sky130A-sram",
        macroKind: "sram",
        singleFile: true,
        selfCheck: true,
      });
      assert.equal(compiled.tracks[0]?.macroKind, "sram");
      assert.equal(compiled.tracks[0]?.hardMacros?.["sky130_sram_1kbyte_1rw1r_32x256_8"]?.obstructions.length, 1);
      assert.ok(compiled.tracks[0]?.hardMacros?.["sky130_sram_1kbyte_1rw1r_32x256_8"]?.pins["din0[0]"]);
    } finally {
      fs.rmSync(tmpIn, { recursive: true, force: true });
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it("runs offline GlobalFoundries GF180MCU D (0.56 um pitch / 3.92 um row height) tapeout end-to-end", async () => {
    const { GF180MCU_PDK_MANIFEST, createBundledGf180McuPdkProvider, createGf180McuPdkProvider } =
      await loadPdkBundle<Gf180McuModule>("pdk-gf180mcu");
    assert.equal(typeof createGf180McuPdkProvider, "function");
    assert.equal(GF180MCU_PDK_MANIFEST.id, "gf180mcuD");

    const gfAsset = path.join(PACKAGES_DIR, "pdk-gf180mcu/assets/gf180mcuD-7t5v0.mspdk");
    assert.ok(fs.existsSync(gfAsset), "Expected assets/gf180mcuD-7t5v0.mspdk to exist");

    const provider = createBundledGf180McuPdkProvider();
    const manifest = await provider.getManifest();
    const track = manifest.tracks[0]!;
    assert.equal(manifest.id, "gf180mcuD");
    assert.equal(track.id, "gf180mcu_fd_sc_mcu7t5v0");
    assert.equal(track.siteWidthDb, 560);
    assert.equal(track.rowHeightDb, 3920);
    assert.ok(track.physicalCells?.fill.length);
    assert.ok(track.multiDriveMap?.["NAND2"]?.x4);

    const fp = await provider.getFootprints(track.id);
    assert.equal(fp.siteWidthDb, 560);
    assert.equal(fp.rowHeightDb, 3920);
    assert.ok(Object.keys(fp.cells).length >= 60);

    const verilog =
      "module gf_counter(input clk, input rst, input a, input b, output reg y, output reg z); always @(posedge clk) if (rst) begin y <= 0; z <= 0; end else begin y <= a ^ b; z <= a | b; end endmodule\n";
    const res = await runRtlToGdsiiTapeoutWithPdk(verilog, provider, {
      verifyLec: true,
      utilization: 0.35,
      padlessMacro: true,
    });
    assert.equal(res.pdkId, "gf180mcuD");
    assert.equal(res.trackId, "gf180mcu_fd_sc_mcu7t5v0");
    assert.equal(res.tapeout.lec?.equivalent, true);
    assert.equal(res.tapeout.drcDiagnostics.length, 0);
    assert.equal(res.tapeout.routing.fallbackNetCount, 0);
    assert.equal(res.tapeout.placement.siteWidthDb, 560);
    assert.equal(res.tapeout.placement.rowHeightDb, 3920);
    assert.ok(res.tapeout.library.structures.some((s) => s.name.startsWith("gf180mcu_fd_sc_mcu7t5v0__")));
    assert.ok(res.sta.wnsNs > 0);
  });

  it("runs offline IHP SG13G2 BiCMOS 130nm (0.48 um pitch / 3.78 um row height) tapeout end-to-end", async () => {
    const { IHP_SG13G2_PDK_MANIFEST, createBundledIhpSg13g2PdkProvider, createIhpSg13g2PdkProvider } =
      await loadPdkBundle<IhpSg13g2Module>("pdk-ihp-sg13g2");
    assert.equal(typeof createIhpSg13g2PdkProvider, "function");
    assert.equal(IHP_SG13G2_PDK_MANIFEST.id, "ihp-sg13g2");

    const ihpAsset = path.join(PACKAGES_DIR, "pdk-ihp-sg13g2/assets/ihp-sg13g2-stdcell.mspdk");
    assert.ok(fs.existsSync(ihpAsset), "Expected assets/ihp-sg13g2-stdcell.mspdk to exist");

    const provider = createBundledIhpSg13g2PdkProvider();
    const manifest = await provider.getManifest();
    const track = manifest.tracks[0]!;
    assert.equal(manifest.id, "ihp-sg13g2");
    assert.equal(track.id, "sg13g2_stdcell");
    assert.equal(track.siteWidthDb, 480);
    assert.equal(track.rowHeightDb, 3780);
    assert.ok(track.physicalCells?.fill.length);
    assert.ok(track.multiDriveMap?.["INV"]?.x4);

    const fp = await provider.getFootprints(track.id);
    assert.equal(fp.siteWidthDb, 480);
    assert.equal(fp.rowHeightDb, 3780);
    assert.ok(Object.keys(fp.cells).length >= 60);

    const verilog =
      "module ihp_logic(input clk, input rst, input a, input b, output reg y, output reg z); always @(posedge clk) if (rst) begin y <= 0; z <= 0; end else begin y <= a ^ b; z <= a | b; end endmodule\n";
    const res = await runRtlToGdsiiTapeoutWithPdk(verilog, provider, {
      verifyLec: true,
      utilization: 0.35,
      padlessMacro: true,
    });
    assert.equal(res.pdkId, "ihp-sg13g2");
    assert.equal(res.trackId, "sg13g2_stdcell");
    assert.equal(res.tapeout.lec?.equivalent, true);
    assert.equal(res.tapeout.drcDiagnostics.length, 0);
    assert.equal(res.tapeout.routing.fallbackNetCount, 0);
    assert.equal(res.tapeout.placement.siteWidthDb, 480);
    assert.equal(res.tapeout.placement.rowHeightDb, 3780);
    assert.ok(res.tapeout.library.structures.some((s) => s.name.startsWith("sg13g2_")));
    assert.ok(res.sta.wnsNs > 0);
  });

  it("derives generalized BEOL rules and legalizes routing conflicts across sky130A, gf180mcuD, ihp-sg13g2, and custom PDKs", () => {
    const sky = deriveBeolRulesFromPdk("sky130A", 460);
    assert.equal(sky.hasLocalInterconnectPins, true);
    assert.equal(sky.blockM1PowerRails, true);
    assert.deepEqual(
      sky.metals.map((m) => m.trackStride),
      [1, 1, 2, 2, 7],
    );
    assert.deepEqual(
      sky.metals.map((m) => m.gdsLayer),
      [68, 69, 70, 71, 72],
    );

    const gf = deriveBeolRulesFromPdk("gf180mcuD", 560);
    assert.equal(gf.hasLocalInterconnectPins, false);
    assert.equal(gf.blockM1PowerRails, false);
    assert.equal(gf.metals[0].minSpaceDb, 280);
    assert.deepEqual(
      gf.metals.map((m) => m.trackStride),
      [1, 1, 1, 1, 2],
    );

    const ihp = deriveBeolRulesFromPdk("ihp-sg13g2", 480);
    assert.equal(ihp.hasLocalInterconnectPins, false);
    assert.equal(ihp.blockM1PowerRails, false);
    assert.deepEqual(
      ihp.metals.map((m) => m.trackStride),
      [1, 1, 1, 1, 2],
    );

    const custom = deriveBeolRulesFromPdk("custom-28nm", 500, [
      { name: "met1", gdsLayer: 31, gdsDatatype: 1 },
      { name: "met2", gdsLayer: 32, gdsDatatype: 2 },
      { name: "met3", gdsLayer: 33, gdsDatatype: 3 },
      { name: "met4", gdsLayer: 34, gdsDatatype: 4 },
      { name: "met5", gdsLayer: 35, gdsDatatype: 5 },
    ]);
    assert.equal(custom.pdkId, "custom-28nm");
    assert.equal(custom.hasLocalInterconnectPins, false);
    assert.equal(custom.blockM1PowerRails, false);
    assert.deepEqual(
      custom.metals.map((m) => m.gdsLayer),
      [31, 32, 33, 34, 35],
    );
    assert.deepEqual(
      custom.metals.map((m) => m.trackStride),
      [1, 1, 1, 1, 2],
    );

    for (const [beolRules, pitch] of [
      [SKY130A_BEOL_RULES, 460],
      [GF180MCU_BEOL_RULES, 560],
      [IHP_SG13G2_BEOL_RULES, 480],
    ] as const) {
      const dummyPlacement: PlacementResult = {
        netlist: {
          moduleName: `beol_${beolRules.pdkId}`,
          inputs: ["a", "b"],
          outputs: ["y"],
          cells: [],
          totalAreaUnits: 0,
        },
        coreX0Db: pitch * 2,
        coreY0Db: pitch * 2,
        coreWidthDb: pitch * 14,
        coreHeightDb: pitch * 10,
        dieWidthDb: pitch * 18,
        dieHeightDb: pitch * 14,
        numRows: 2,
        siteWidthDb: pitch,
        rowHeightDb: pitch * 5,
        utilization: 0.5,
        cells: [],
        fillers: [],
        ioPins: [],
        hpwlUm: 0,
      };
      const conflictWires = [
        {
          net: "net_a",
          layer: 9,
          widthDb: beolRules.metals[2].widthDb,
          points: [
            { x: pitch * 4, y: pitch * 6 },
            { x: pitch * 12, y: pitch * 6 },
          ],
        },
        {
          net: "net_b",
          layer: 9,
          widthDb: beolRules.metals[2].widthDb,
          points: [
            { x: pitch * 6, y: pitch * 4 },
            { x: pitch * 6, y: pitch * 6 },
            { x: pitch * 10, y: pitch * 6 },
            { x: pitch * 10, y: pitch * 8 },
          ],
        },
      ];
      const legalized = legalizeBeolDetailedRouting(dummyPlacement, conflictWires, [], {
        trackPitchDb: pitch,
        beolRules,
        padlessMacro: true,
        layerStrides: [...beolRules.metals.map((m) => m.trackStride)],
      });
      assert.equal(legalized.remainingBeolShorts, 0, `${beolRules.pdkId} remainingBeolShorts`);
      assert.equal(legalized.remainingBeolSpacings, 0, `${beolRules.pdkId} remainingBeolSpacings`);
      assert.ok(legalized.reroutedNets >= 1, `${beolRules.pdkId} expected >= 1 rerouted net`);
    }
  });
});
