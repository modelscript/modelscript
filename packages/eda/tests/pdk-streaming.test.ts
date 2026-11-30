// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_CLEANROOM_LIBERTY } from "../src/formats/liberty.js";
import {
  CleanroomPdkProvider,
  FsPdkCache,
  HttpRangePdkProvider,
  MemoryPdkProvider,
  SKY130A_STDCELL_MAP,
  compilePdkDirectory,
  decodeMsgdsCellChunk,
  decodeMslef,
  decodeMslibCellChunk,
  decodeMspdkContainer,
  encodeMsgdsArchive,
  encodeMslef,
  encodeMslibArchive,
  encodeMspdkContainer,
  runProgressiveTapeoutWithPdk,
  runRtlToGdsiiTapeoutWithPdk,
  type PdkFootprintCell,
  type PdkManifest,
  type PdkTrackFootprints,
} from "../src/pdk/index.js";
import { CLEANROOM_STDCELLS } from "../src/pnr/stdcells.js";

function buildMockSky130Archive() {
  const trackId = "sky130_fd_sc_hd";
  const fpCells: Record<string, PdkFootprintCell> = {};
  const gdsStructs = [];

  for (const [canonKey, macro] of Object.entries(CLEANROOM_STDCELLS)) {
    const fName = SKY130A_STDCELL_MAP[canonKey as keyof typeof SKY130A_STDCELL_MAP]?.foundryCell ?? canonKey;
    fpCells[fName] = {
      name: fName,
      widthDb: macro.widthDb,
      heightDb: 2720,
      areaUm2: Number((macro.widthDb * 1e-3 * 2.72).toFixed(4)),
      pins: { ...macro.pins },
    };
    gdsStructs.push({
      ...macro.structure,
      name: fName,
    });
  }

  const footprints: PdkTrackFootprints = {
    siteWidthDb: 460,
    rowHeightDb: 2720,
    dbUnitToUm: 1e-3,
    cells: fpCells,
  };
  const mslef = encodeMslef(footprints);

  const mappedLibCells: typeof DEFAULT_CLEANROOM_LIBERTY.cells = {};
  for (const [canonKey, libCell] of Object.entries(DEFAULT_CLEANROOM_LIBERTY.cells)) {
    const fName = SKY130A_STDCELL_MAP[canonKey as keyof typeof SKY130A_STDCELL_MAP]?.foundryCell ?? canonKey;
    mappedLibCells[fName] = { ...libCell, name: fName };
  }
  const mslib = encodeMslibArchive({ ...DEFAULT_CLEANROOM_LIBERTY, cells: mappedLibCells });
  const msgds = encodeMsgdsArchive(gdsStructs, 1e-9);

  const manifest: PdkManifest = {
    schemaVersion: 1,
    id: "sky130A-test",
    name: "SkyWater SKY130A (Test Fixture)",
    foundry: "SkyWater",
    nodeNm: 130,
    license: "Apache-2.0",
    version: "1.0.0-test",
    mirrors: [],
    layers: [],
    tracks: [
      {
        id: trackId,
        label: "High Density",
        siteWidthDb: 460,
        rowHeightDb: 2720,
        dbUnitToUm: 1e-3,
        mslefFile: `${trackId}.mslef`,
        mslefBytes: mslef.byteLength,
        mslefSha256: "test",
        msgdsFile: `${trackId}.msgds`,
        msgdsBytes: msgds.byteLength,
        msgdsSha256: msgds.sha256,
        cellGdsRanges: msgds.cellRanges,
        stdCellMap: SKY130A_STDCELL_MAP,
        corners: [
          {
            id: "tt_025C_1v80",
            process: "tt",
            voltageV: 1.8,
            tempC: 25,
            mslibFile: `${trackId}__tt_025C_1v80.mslib`,
            totalBytes: mslib.bytes.byteLength,
            sha256: mslib.sha256,
            cellRanges: mslib.cellRanges,
          },
        ],
      },
    ],
    totalRemoteBytes: mslef.byteLength + mslib.bytes.byteLength + msgds.bytes.byteLength,
  };

  return { manifest, mslef, mslibBytes: mslib.bytes, msgdsBytes: msgds.bytes };
}

describe("PDK Streaming, Binary Codecs, Cache Failover & Compiler", () => {
  it("round-trips .mslef, .mslib, and .msgds binary slices accurately", () => {
    const { mslef, mslibBytes, msgdsBytes, manifest } = buildMockSky130Archive();
    const fp = decodeMslef(mslef);
    assert.equal(fp.siteWidthDb, 460);
    assert.equal(fp.rowHeightDb, 2720);
    assert.ok(fp.cells["sky130_fd_sc_hd__nand2_1"]);

    const track = manifest.tracks[0]!;
    const corner = track.corners[0]!;
    const nandRange = corner.cellRanges["sky130_fd_sc_hd__nand2_1"]!;
    const libCell = decodeMslibCellChunk(mslibBytes.subarray(nandRange.offset, nandRange.offset + nandRange.length));
    assert.equal(libCell.name, "sky130_fd_sc_hd__nand2_1");
    assert.ok(libCell.pins["Y"]);

    const gdsRange = track.cellGdsRanges["sky130_fd_sc_hd__nand2_1"]!;
    const gdsStruct = decodeMsgdsCellChunk(msgdsBytes.subarray(gdsRange.offset, gdsRange.offset + gdsRange.length));
    assert.equal(gdsStruct.name, "sky130_fd_sc_hd__nand2_1");
    assert.ok(gdsStruct.elements.length > 0);
  });

  it("streams only used cell ranges over HTTP 206 with S3 -> GitHub failover and persistent FsPdkCache", async () => {
    const { manifest, mslef, mslibBytes, msgdsBytes } = buildMockSky130Archive();
    const files: Record<string, Uint8Array> = {
      "sky130_fd_sc_hd.mslef": mslef,
      "sky130_fd_sc_hd__tt_025C_1v80.mslib": mslibBytes,
      "sky130_fd_sc_hd.msgds": msgdsBytes,
    };

    let primaryRequests = 0;
    let rangeHeaderCount = 0;

    // Primary S3 mirror simulates 503 failure to verify automatic failover to GitHub Release mirror
    const failingPrimary = http.createServer((_req, res) => {
      primaryRequests++;
      res.writeHead(503);
      res.end("Service Unavailable");
    });

    const healthySecondary = http.createServer((req, res) => {
      const name = (req.url ?? "/").replace(/^\/+/, "");
      const buf = files[name];
      if (!buf) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const rangeHeader = req.headers.range;
      if (rangeHeader && /^bytes=(\d+)-(\d+)$/.test(rangeHeader)) {
        rangeHeaderCount++;
        const [, sStr, eStr] = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
        const start = Number.parseInt(sStr!, 10);
        const end = Math.min(buf.byteLength - 1, Number.parseInt(eStr!, 10));
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${buf.byteLength}`,
          "Content-Length": String(end - start + 1),
        });
        res.end(Buffer.from(buf.subarray(start, end + 1)));
        return;
      }
      res.writeHead(200, { "Content-Length": String(buf.byteLength) });
      res.end(Buffer.from(buf));
    });

    await new Promise<void>((r) => failingPrimary.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => healthySecondary.listen(0, "127.0.0.1", r));
    const addr1 = failingPrimary.address() as { port: number };
    const addr2 = healthySecondary.address() as { port: number };

    const cacheDir = path.resolve(import.meta.dirname, ".tmp-pdk-fs-cache");
    try {
      const cache = new FsPdkCache(cacheDir);
      const provider = new HttpRangePdkProvider({
        manifest,
        mirrors: [
          { kind: "s3", baseUrl: `http://127.0.0.1:${addr1.port}`, priority: 1 },
          { kind: "github-release", baseUrl: `http://127.0.0.1:${addr2.port}`, priority: 2 },
        ],
        cache,
      });

      const verilog =
        "module tiny_inv(input clk, input rst, input a, output reg y); always @(posedge clk) if (rst) y <= 0; else y <= ~a; endmodule\n";
      const passes: number[] = [];
      const res = await runProgressiveTapeoutWithPdk(verilog, provider, { verifyLec: true }, (p1) => {
        passes.push(p1.pass);
      });
      passes.push(res.pass);

      assert.deepEqual(passes, [1, 2]);
      assert.equal(res.tapeout.lec?.equivalent, true);
      assert.ok(primaryRequests > 0);
      assert.ok(rangeHeaderCount > 0);
      assert.ok(res.streamedCellsCount > 0);
      assert.equal(res.cacheStats.backend, "fs");
      assert.ok(res.cacheStats.cachedBytes > 0);
      assert.ok(res.tapeout.library.structures.some((s) => s.name.startsWith("sky130_fd_sc_hd__")));

      // Second run must hit local FsPdkCache with zero additional remote requests
      const beforeSecondaryRanges = rangeHeaderCount;
      const cachedRun = await runRtlToGdsiiTapeoutWithPdk(verilog, provider, { verifyLec: true });
      assert.equal(rangeHeaderCount, beforeSecondaryRanges);
      assert.ok(cachedRun.cacheStats.hits > res.cacheStats.hits);
    } finally {
      await new Promise<void>((r) => failingPrimary.close(() => r()));
      await new Promise<void>((r) => healthySecondary.close(() => r()));
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("compiles a fixture PDK directory with compilePdkDirectory and passes CleanroomPdkProvider sanity check", async () => {
    const cleanProv = new CleanroomPdkProvider();
    const verilog = "module comb(input a, input b, output y); assign y = a & b; endmodule\n";
    const cleanRes = await runRtlToGdsiiTapeoutWithPdk(verilog, cleanProv);
    assert.equal(cleanRes.pdkId, "cleanroom-180");
    assert.equal(cleanRes.tapeout.lec?.equivalent, true);

    const tmpFixtureIn = path.resolve(import.meta.dirname, ".tmp-pdk-compile-in");
    const tmpFixtureOut = path.resolve(import.meta.dirname, ".tmp-pdk-compile-out");
    try {
      const trackInDir = path.join(tmpFixtureIn, "tracks", "sky130_fd_sc_hd");
      fs.mkdirSync(trackInDir, { recursive: true });
      fs.writeFileSync(
        path.join(trackInDir, "sky130_fd_sc_hd.lef"),
        [
          "DATABASE MICRONS 1000 ;",
          "MACRO sky130_fd_sc_hd__nand2_1",
          "  CLASS CORE ;",
          "  SIZE 1.38 BY 2.72 ;",
          "  PIN A",
          "  END A",
          "  PIN B",
          "  END B",
          "  PIN Y",
          "  END Y",
          "END sky130_fd_sc_hd__nand2_1",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(trackInDir, "tt_025C_1v80.lib"),
        [
          "library (sky130_test) {",
          "  nom_voltage : 1.8;",
          "  nom_temperature : 25.0;",
          "  cell (sky130_fd_sc_hd__nand2_1) {",
          "    area : 3.75;",
          "    pin (A) { direction : input; capacitance : 1.5; }",
          "    pin (B) { direction : input; capacitance : 1.5; }",
          "    pin (Y) { direction : output; capacitance : 0.0; }",
          "  }",
          "}",
        ].join("\n"),
      );
      const { msgdsBytes } = buildMockSky130Archive();
      const gdsSlice = msgdsBytes.subarray(
        8,
        8 + buildMockSky130Archive().manifest.tracks[0]!.cellGdsRanges["sky130_fd_sc_hd__nand2_1"]!.length,
      );
      fs.writeFileSync(path.join(trackInDir, "sky130_fd_sc_hd.gds"), gdsSlice);

      const compiled = await compilePdkDirectory({
        inputDir: tmpFixtureIn,
        outputDir: tmpFixtureOut,
        pdkId: "sky130A",
        s3Url: "https://pdk-cdn.modelscript.org/sky130A",
        githubUrl: "https://github.com/modelscript/modelscript-pdks/releases/download/v1",
        selfCheck: true,
        singleFile: true,
      });

      assert.equal(compiled.id, "sky130A");
      assert.equal(compiled.mirrors.length, 2);
      assert.ok(fs.existsSync(path.join(tmpFixtureOut, "pdk-manifest.json")));
      assert.ok(fs.existsSync(path.join(tmpFixtureOut, "sky130_fd_sc_hd.mslef")));
      assert.ok(fs.existsSync(path.join(tmpFixtureOut, "sky130_fd_sc_hd.msgds")));
      assert.ok(fs.existsSync(path.join(tmpFixtureOut, "sky130A.mspdk")));

      const mspdkBytes = fs.readFileSync(path.join(tmpFixtureOut, "sky130A.mspdk"));
      const decodedContainer = decodeMspdkContainer(mspdkBytes);
      assert.equal(decodedContainer.manifest.id, "sky130A");
      const containerProvider = decodedContainer.toMemoryProvider();
      const offlineTapeout = await runRtlToGdsiiTapeoutWithPdk(
        "module airgap(input clk, input rst, input a, input b, output reg y); always @(posedge clk) if (rst) y <= 0; else y <= ~(a & b); endmodule\n",
        containerProvider,
        { verifyLec: true },
      );
      assert.equal(offlineTapeout.tapeout.lec?.equivalent, true);

      const roundProv = new MemoryPdkProvider({
        manifest: compiled,
        mslefByTrack: { sky130_fd_sc_hd: fs.readFileSync(path.join(tmpFixtureOut, "sky130_fd_sc_hd.mslef")) },
        mslibByTrackCorner: {
          "sky130_fd_sc_hd:tt_025C_1v80": fs.readFileSync(
            path.join(tmpFixtureOut, "sky130_fd_sc_hd__tt_025C_1v80.mslib"),
          ),
        },
        msgdsByTrack: { sky130_fd_sc_hd: fs.readFileSync(path.join(tmpFixtureOut, "sky130_fd_sc_hd.msgds")) },
      });
      const fp = await roundProv.getFootprints("sky130_fd_sc_hd");
      assert.ok(fp.cells["sky130_fd_sc_hd__nand2_1"]);

      // Direct encodeMspdkContainer smoke check on full mock archive
      const {
        manifest: mockMan,
        mslef: mockMslef,
        mslibBytes: mockMslib,
        msgdsBytes: mockMsgds,
      } = buildMockSky130Archive();
      const packed = encodeMspdkContainer(mockMan, {
        [mockMan.tracks[0]!.mslefFile]: mockMslef,
        [mockMan.tracks[0]!.msgdsFile]: mockMsgds,
        [mockMan.tracks[0]!.corners[0]!.mslibFile]: mockMslib,
      });
      const unpacked = decodeMspdkContainer(packed);
      assert.equal(unpacked.manifest.id, "sky130A-test");
      assert.equal(unpacked.getBlob(mockMan.tracks[0]!.mslefFile)?.byteLength, mockMslef.byteLength);
    } finally {
      fs.rmSync(tmpFixtureIn, { recursive: true, force: true });
      fs.rmSync(tmpFixtureOut, { recursive: true, force: true });
    }
  });
});
