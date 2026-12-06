// SPDX-License-Identifier: AGPL-3.0-or-later

import { createRuntimeBinaryCodec } from "@modelscript/dsl";
import { unzipSync } from "fflate";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildVtuSpatialIndex,
  COMSOL_MPH_CONTAINER_DECL,
  createHdf5ChunkBTreeIndex,
  decodeBinaryVtuArray,
  decodeNetcdfClassic,
  detectHdf5Superblock,
  encodeBinaryVtuArray,
  encodeNetcdfClassic,
  MODBUS_RTU_CODEC,
  OASIS_HEADER_CODEC,
  packComsolMphArchive,
  parseComsolMphArchive,
  parseFluentCaseSexpr,
  USTAR_HEADER_CODEC,
} from "../src/index.js";

describe("Binary CAE & Multiphysics Codecs", () => {
  it("encodes and decodes raw and zlib-compressed binary VTU DataArrays", () => {
    const coords = [0, 0, 0, 1.5, 2.5, -0.5];
    const rawB64 = encodeBinaryVtuArray(coords, "Float64", false);
    const rawDec = decodeBinaryVtuArray(rawB64, "Float64", false);
    assert.equal(rawDec.length, 6);
    assert.ok(Math.abs(rawDec[4]! - 2.5) < 1e-12);

    const zB64 = encodeBinaryVtuArray([10, 20, 30, 40], "Int32", true);
    const zDec = decodeBinaryVtuArray(zB64, "Int32", true);
    assert.deepEqual(Array.from(zDec), [10, 20, 30, 40]);
  });

  it("encodes/decodes NetCDF classic (CDF\\x01) binary files and detects HDF5 superblocks", () => {
    const bytes = encodeNetcdfClassic({
      dimensions: [{ name: "num_nodes", length: 3 }],
      variables: [
        { name: "coordx", dimensions: ["num_nodes"], type: "double", values: [0.0, 1.25, 2.5] },
        { name: "node_id", dimensions: ["num_nodes"], type: "int", values: [1, 2, 3] },
      ],
    });
    assert.equal(String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!), "CDF");
    assert.equal(bytes[3], 1);

    const decoded = decodeNetcdfClassic(bytes);
    assert.equal(decoded.dimensions[0]!.name, "num_nodes");
    assert.equal(decoded.variables[0]!.values[1], 1.25);
    assert.deepEqual(decoded.variables[1]!.values, [1, 2, 3]);

    const hdf5Header = Uint8Array.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    assert.equal(detectHdf5Superblock(hdf5Header), true);
    assert.equal(detectHdf5Superblock(bytes), false);
  });

  it("packs/parses COMSOL .mph archives and parses ANSYS Fluent .cas S-expressions", () => {
    const mphBytes = packComsolMphArchive({
      title: "Conjugate Heat Transfer",
      version: "6.2",
      parameters: { T_in: "293.15[K]", U_in: "1.5[m/s]" },
      physicsInterfaces: ["ht", "spf"],
      studies: ["std1"],
    });
    const parsedMph = parseComsolMphArchive(mphBytes);
    assert.equal(parsedMph.title, "Conjugate Heat Transfer");
    assert.equal(parsedMph.parameters["T_in"], "293.15[K]");
    assert.deepEqual(parsedMph.physicsInterfaces, ["ht", "spf"]);

    const cas = `
      (0 "ANSYS Fluent Mesh")
      (2 3)
      (10 (1 1 a 1 3))
      (12 (2 1 14 1 1))
      (13 (3 1 8 4 0))
      (39 (3 velocity-inlet inlet_face))
    `;
    const parsedCas = parseFluentCaseSexpr(cas);
    assert.equal(parsedCas.dimension, 3);
    assert.equal(parsedCas.nodeZones[0]!.lastIndex, 10);
    assert.equal(parsedCas.cellZones[0]!.lastIndex, 20);
    assert.equal(parsedCas.boundaryLabels[0]!.name, "inlet_face");
  });

  it("supports HDF5 B+Tree chunk index, VTU 3D R-Tree, COMSOL containerDecl, and MODBUS/USTAR/OASIS codecs", async () => {
    const hdfIdx = createHdf5ChunkBTreeIndex([
      { coords: [0, 0, 0], byteOffset: 4096 },
      { coords: [0, 1, 2], byteOffset: 16384 },
      { coords: [3, 2, 1], byteOffset: 65536 },
    ]);
    assert.equal(hdfIdx.lookup([0, 1, 2]), 16384);
    assert.equal(hdfIdx.lookup([3, 2, 1]), 65536);
    assert.equal(hdfIdx.lookup([9, 9, 9]), undefined);

    // 2 tetrahedron/hex cells in 3D VTU grid
    const pts = Float64Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 10, 10, 10, 12, 10, 10, 10, 12, 10, 10, 10, 12]);
    const conn = Int32Array.from([0, 1, 2, 3, 4, 5, 6, 7]);
    const offsets = Int32Array.from([4, 8]);
    const vtuTree = buildVtuSpatialIndex(pts, conn, offsets);
    assert.deepEqual(vtuTree.queryPoint(0.2, 0.2, 0.2), [0]);
    assert.deepEqual(vtuTree.queryBox(9.5, 9.5, 11, 11, 9.5, 11), [1]);

    // COMSOL .mph ContainerDeclaration extraction
    const mphBytes = packComsolMphArchive({
      title: "Structural Bracket",
      version: "6.2",
      parameters: { E: "2e11[Pa]" },
      physicsInterfaces: ["solid"],
      studies: ["stat1"],
    });
    const td = new TextDecoder();
    const te = new TextEncoder();
    const extracted = await COMSOL_MPH_CONTAINER_DECL.extract(mphBytes, {
      zip: {
        entries: (d) =>
          Object.entries(unzipSync(d)).map(([name, val]) => ({
            name,
            size: val.byteLength,
            compressedSize: val.byteLength,
            isDirectory: false,
            compressionMethod: 8,
          })),
        read: (d, p) => unzipSync(d)[p] ?? null,
        readText: (d, p) => {
          const v = unzipSync(d)[p];
          return v ? td.decode(v) : null;
        },
      },
      xml: {
        extractAttr: () => null,
        extractAttrFromStr: () => null,
        extractTags: () => [],
        parse: () => ({}),
      },
      inflate: (b) => b,
      deflate: (b) => b,
      text: { decode: (b) => td.decode(b), encode: (s) => te.encode(s) },
      glob: { match: (p, pat) => (typeof pat === "string" ? p === pat : pat.test(p)) },
    });
    assert.equal(extracted?.manifest?.path, "modelinfo.xml");

    // Modbus RTU declarative codec
    const mbRt = createRuntimeBinaryCodec(MODBUS_RTU_CODEC);
    const mbBytes = mbRt.encode({ slaveId: 1, functionCode: 3, startAddress: 100, quantity: 4, crc: 0 });
    assert.equal(mbRt.decode(mbBytes)["quantity"], 4);

    // USTAR header declarative codec
    const ustarRt = createRuntimeBinaryCodec(USTAR_HEADER_CODEC);
    const tarBytes = ustarRt.encode({
      name: "model.mo",
      mode: 0o644,
      uid: 0,
      gid: 0,
      size: 128,
      mtime: 1000,
      chksum: 0,
      typeflag: 48,
      linkname: "",
      magic: "ustar",
      version: "00",
      padding: new Uint8Array(247),
    });
    assert.equal(tarBytes.byteLength, 512);
    assert.equal(ustarRt.decode(tarBytes)["size"], 128);

    // OASIS header declarative codec
    const oasisRt = createRuntimeBinaryCodec(OASIS_HEADER_CODEC);
    const oasBytes = oasisRt.encode({
      magic: "%SEMI-OASIS\r\n",
      recordType: 1,
      version: "1.0",
      unit: 1,
    });
    assert.equal(oasisRt.decode(oasBytes)["version"], "1.0");
  });
});
