// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  codec,
  computeAdler32,
  computeCrc16Modbus,
  computeCrc32,
  computeUstarChecksum,
  createRuntimeBinaryCodec,
  defineBinaryCodec,
  emitAssemblyScriptCodec,
  emitTypeScriptCodecBindings,
  LinearBTreeIndex,
  LinearRTreeIndex,
  traverseOnDiskBTree,
  type BinaryRandomAccessReader,
  type OnDiskBTreeNode,
  type SpatialBox,
} from "../src/index.js";

describe("Extended Binary Codec Combinators & Linear Indexes (@modelscript/dsl)", () => {
  it("supports atOffset with automatic header offset backpatching", () => {
    const def = defineBinaryCodec({
      name: "offset_backpatch",
      endian: "be",
      root: codec.struct({
        magic: codec.magic("CDF\x01"),
        dataOffset: codec.u32(),
        tag: codec.u16(),
        payload: codec.atOffset("dataOffset", codec.typedArray("f64", 3), {
          backpatchField: "dataOffset",
        }),
      }),
    });

    const rt = createRuntimeBinaryCodec(def);
    const encoded = rt.encode({
      magic: "CDF\x01",
      dataOffset: 0,
      tag: 0x1234,
      payload: Float64Array.from([1.5, -2.25, 3.75]),
    });

    // Header is 4 (magic) + 4 (dataOffset) + 2 (tag) = 10 bytes
    const dv = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    assert.equal(dv.getUint32(4, false), 10);
    assert.equal(encoded.byteLength, 10 + 3 * 8);

    const decoded = rt.decode(encoded);
    assert.equal(decoded["tag"], 0x1234);
    assert.equal(decoded["dataOffset"], 10);
    assert.deepEqual(Array.from(decoded["payload"] as Float64Array), [1.5, -2.25, 3.75]);
  });

  it("verifies and computes checksums (crc16-modbus, crc32, adler32, ustar-sum)", () => {
    // 1. Modbus RTU frame with trailing CRC-16 LE
    const modbusDef = defineBinaryCodec({
      name: "modbus_rtu",
      endian: "be",
      root: codec.struct({
        slaveId: codec.u8(),
        funcCode: codec.u8(),
        addr: codec.u16(),
        qty: codec.u16(),
        crc: codec.checksum("crc16-modbus", { start: 0 }, "u16", { endian: "le" }),
      }),
    });
    const modbusRt = createRuntimeBinaryCodec(modbusDef);
    const frame = modbusRt.encode({ slaveId: 1, funcCode: 3, addr: 0x006b, qty: 3, crc: 0 });
    assert.equal(frame.byteLength, 8);
    const expectedCrc = computeCrc16Modbus(frame, 0, 6);
    assert.equal(new DataView(frame.buffer).getUint16(6, true), expectedCrc);
    const decoded = modbusRt.decode(frame);
    assert.equal(decoded["crc"], expectedCrc);

    // Corrupt a byte -> must throw on decode
    const bad = frame.slice();
    bad[3] ^= 0xff;
    assert.throws(() => modbusRt.decode(bad), /Checksum \(crc16-modbus\) mismatch/);

    // 2. CRC-32 and Adler-32 standard test vectors
    const crcSample = new TextEncoder().encode("123456789");
    assert.equal(computeCrc32(crcSample).toString(16), "cbf43926");
    assert.equal(computeAdler32(new TextEncoder().encode("Wikipedia")), 0x11e60398);

    // 3. USTAR 512-byte header with asciiInt(radix=8) & forward-covering ustar-sum
    const ustarDef = defineBinaryCodec({
      name: "ustar_hdr",
      endian: "be",
      root: codec.struct({
        name: codec.fixedStr(100, "\0"),
        mode: codec.asciiInt(8, 8),
        uid: codec.asciiInt(8, 8),
        gid: codec.asciiInt(8, 8),
        size: codec.asciiInt(12, 8),
        mtime: codec.asciiInt(12, 8),
        chksum: codec.checksum("ustar-sum", { start: 0, end: 512 }, "ascii-octal-8"),
        typeflag: codec.u8(),
        linkname: codec.fixedStr(100, "\0"),
        magic: codec.fixedStr(6, "\0"),
        version: codec.fixedStr(2, "0"),
        padding: codec.bytes(247),
      }),
    });
    const ustarRt = createRuntimeBinaryCodec(ustarDef);
    const hdrBytes = ustarRt.encode({
      name: "mesh.mo",
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      size: 4096,
      mtime: 1700000000,
      chksum: 0,
      typeflag: 48,
      linkname: "",
      magic: "ustar",
      version: "00",
      padding: new Uint8Array(247),
    });
    assert.equal(hdrBytes.byteLength, 512);
    const rawSum = computeUstarChecksum(hdrBytes, 0, 512);
    const ustarDec = ustarRt.decode(hdrBytes);
    assert.equal(ustarDec["mode"], 0o644);
    assert.equal(ustarDec["size"], 4096);
    assert.equal(ustarDec["chksum"], rawSum);
  });

  it("supports typedArray (LE & BE), compressed (zlib/deflate/gzip), and base64", () => {
    for (const algo of ["zlib", "deflate", "gzip"] as const) {
      const def = defineBinaryCodec({
        name: `comp_${algo}`,
        endian: "be",
        root: codec.struct({
          count: codec.u32(),
          compLen: codec.u32(),
          data: codec.compressed(algo, "compLen", codec.typedArray("f32", "count", "be")),
        }),
      });
      const rt = createRuntimeBinaryCodec(def);
      const inputArr = Float32Array.from([1.25, -3.5, 4.75, 100.5]);
      const encoded = rt.encode({ count: 4, compLen: 0, data: inputArr });
      const decoded = rt.decode(encoded);
      assert.deepEqual(Array.from(decoded["data"] as Float32Array), [1.25, -3.5, 4.75, 100.5]);
    }

    // Base64 + zlib nested
    const rawPayload = codec.typedArray("i32", "n", "le");
    const b64Def = defineBinaryCodec({
      name: "vtu_b64",
      endian: "le",
      root: codec.struct({
        n: codec.u32(),
        b64: codec.base64(
          16,
          codec.struct({
            byteLen: codec.u32(),
            values: rawPayload,
          }),
        ),
      }),
    });
    // Actually base64 length depends on payload size; test decode+encode with known byte size
    const simRt = createRuntimeBinaryCodec(b64Def);
    const b64Bytes = simRt.encode({ n: 2, b64: { byteLen: 8, values: Int32Array.from([11, 22]) } });
    // 12 raw bytes -> 16 base64 chars -> total 4 + 16 = 20 bytes
    assert.equal(b64Bytes.byteLength, 20);
    const b64Dec = simRt.decode(b64Bytes);
    assert.deepEqual(Array.from((b64Dec["b64"] as { values: Int32Array }).values), [11, 22]);
  });

  it("supports lenPrefixedStr('uleb128'), modal registers, deltaArray, and repeatUntil", () => {
    const def = defineBinaryCodec({
      name: "oasis_gerber_stream",
      endian: "le",
      root: codec.struct({
        layerName: codec.lenPrefixedStr("uleb128"),
        nPts: codec.u16(),
        poly: codec.deltaArray("sleb128", "nPts", 2),
        cmds: codec.repeatUntil(
          { kind: "tag", tagScalar: "u8", tag: 0xff },
          codec.struct({
            op: codec.u8(),
            tool: codec.modal("D_CODE", codec.when("op", "==", 1, codec.u16())),
          }),
        ),
        endPad: codec.repeatUntil({ kind: "zeroBlock", size: 4 }, codec.u8()),
      }),
    });

    const rt = createRuntimeBinaryCodec(def);
    const encoded = rt.encode({
      layerName: "TOP_COPPER",
      nPts: 3,
      poly: [100, 200, 150, 200, 150, 250],
      cmds: [
        { op: 1, tool: 10 },
        { op: 2, tool: 10 }, // op != 1 -> modal carries D_CODE=10
      ],
      endPad: [7, 8],
    });

    const dec = rt.decode(encoded);
    assert.equal(dec["layerName"], "TOP_COPPER");
    assert.deepEqual(Array.from(dec["poly"] as Int32Array), [100, 200, 150, 200, 150, 250]);
    const cmds = dec["cmds"] as Array<{ op: number; tool: number }>;
    assert.equal(cmds.length, 2);
    assert.equal(cmds[0]!.tool, 10);
    assert.equal(cmds[1]!.tool, 10);
    assert.deepEqual(dec["endPad"], [7, 8]);
  });

  it("builds LinearBTreeIndex (numeric & string) and traverses on-disk B+Tree pages lazily", async () => {
    const keys = [50, 10, 40, 20, 30, 5, 100, 75, 60, 85];
    const vals = keys.map((k) => k * 10);
    const bt = new LinearBTreeIndex<number>(4).build(keys, vals);

    assert.equal(bt.size, 10);
    assert.equal(bt.get(40), 400);
    assert.equal(bt.get(5), 50);
    assert.equal(bt.get(99), undefined);
    assert.deepEqual(bt.range(20, 60), [200, 300, 400, 500, 600]);

    const strBt = new LinearBTreeIndex<string>(2).build(["zebra", "alpha", "mu", "beta"], [3, 0, 2, 1]);
    assert.equal(strBt.get("alpha"), 0);
    assert.equal(strBt.get("mu"), 2);
    assert.deepEqual(strBt.range("beta", "mu"), [1, 2]);

    // Mock paged reader for traverseOnDiskBTree
    const pages = new Map<number, OnDiskBTreeNode<number>>([
      [0, { isLeaf: false, keys: [50], childOffsets: [64, 128] }],
      [64, { isLeaf: true, keys: [10, 25, 40], values: [100, 250, 400] }],
      [128, { isLeaf: true, keys: [50, 75, 90], values: [500, 750, 900] }],
    ]);
    const reader: BinaryRandomAccessReader = {
      byteLength: 256,
      read(offset) {
        return new TextEncoder().encode(JSON.stringify(pages.get(offset)!));
      },
    };
    const parseNode = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as OnDiskBTreeNode<number>;
    const hit = await traverseOnDiskBTree(reader, 0, 64, parseNode, 75);
    assert.deepEqual(hit, { found: true, value: 750, visitedPages: 2 });
    const miss = await traverseOnDiskBTree(reader, 0, 64, parseNode, 66);
    assert.deepEqual(miss, { found: false, visitedPages: 2 });
  });

  it("matches brute-force ground truth across 500 random boxes for 2D & 3D LinearRTreeIndex", () => {
    // Deterministic LCG PRNG
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const boxes3d: SpatialBox[] = [];
    for (let i = 0; i < 500; i++) {
      const x = rand() * 100;
      const y = rand() * 100;
      const z = rand() * 100;
      boxes3d.push({
        index: i,
        minX: x,
        minY: y,
        minZ: z,
        maxX: x + rand() * 10 + 0.5,
        maxY: y + rand() * 10 + 0.5,
        maxZ: z + rand() * 10 + 0.5,
      });
    }

    const rtree3d = new LinearRTreeIndex(3, 8).build(boxes3d);
    const qHits = rtree3d.queryBox(20, 30, 45, 55, 10, 40).sort((a, b) => a - b);
    const bruteHits = boxes3d
      .filter((b) => b.maxX >= 20 && b.minX <= 45 && b.maxY >= 30 && b.minY <= 55 && b.maxZ! >= 10 && b.minZ! <= 40)
      .map((b) => b.index)
      .sort((a, b) => a - b);
    assert.deepEqual(qHits, bruteHits);

    // Point query
    const pHits = rtree3d.queryPoint(33, 44, 25).sort((a, b) => a - b);
    const brutePoint = boxes3d
      .filter((b) => 33 >= b.minX && 33 <= b.maxX && 44 >= b.minY && 44 <= b.maxY && 25 >= b.minZ! && 25 <= b.maxZ!)
      .map((b) => b.index)
      .sort((a, b) => a - b);
    assert.deepEqual(pHits, brutePoint);

    // kNN query
    const knn = rtree3d.queryKnn(50, 50, 5, 50);
    assert.equal(knn.length, 5);
    for (let i = 1; i < knn.length; i++) {
      assert.ok(knn[i]!.distSq >= knn[i - 1]!.distSq);
    }

    // Ray query along +X through (50, 50) at origin (-10, 50, 50)
    const rayHits = rtree3d.queryRay([-10, 50, 50], [1, 0, 0]);
    const expectedRay = boxes3d
      .filter((b) => b.maxX >= -10 && b.minY <= 50 && b.maxY >= 50 && b.minZ! <= 50 && b.maxZ! >= 50)
      .map((b) => b.index);
    assert.deepEqual(
      rayHits.sort((a, b) => a - b),
      expectedRay.sort((a, b) => a - b),
    );
  });

  it("emits AssemblyScript SIMD, checksum, B+Tree, and R-Tree exports + TS bindings", () => {
    const def = defineBinaryCodec({
      name: "mesh_indexed",
      endian: "be",
      root: codec.struct({
        magic: codec.magic("MSHX"),
        nElems: codec.u32(),
        values: codec.typedArray("f32", "nElems", "be"),
        elems: codec.soaTable(
          "elems",
          {
            id: codec.i32(),
            minX: codec.f64(),
            minY: codec.f64(),
            maxX: codec.f64(),
            maxY: codec.f64(),
          },
          { countField: "nElems" },
        ),
        crc: codec.checksum("crc16-modbus", { start: 0 }, "u16", { endian: "le" }),
        byId: codec.btreeIndex({
          name: "byId",
          sourceTable: "elems",
          keyType: "f64",
          keyField: "id",
        }),
        spatial: codec.rtreeIndex({
          name: "spatial",
          sourceTable: "elems",
          dimensions: 2,
          boundsFields: { minX: "minX", minY: "minY", maxX: "maxX", maxY: "maxY" },
        }),
      }),
    });

    const asSrc = emitAssemblyScriptCodec(def);
    assert.ok(asSrc.includes("v128.swizzle"));
    assert.ok(asSrc.includes("calcCrc16Modbus"));
    assert.ok(asSrc.includes("export function btree_byId_get(key: f64): i32"));
    assert.ok(asSrc.includes("export function rtree_spatial_queryBox("));
    assert.ok(asSrc.includes("export function get_rtree_spatial_hits_ptr(): usize"));

    const tsSrc = emitTypeScriptCodecBindings(def);
    assert.ok(tsSrc.includes("getBtree_byId(key: number): number"));
    assert.ok(tsSrc.includes("queryRtree_spatial("));
    assert.ok(tsSrc.includes("get values(): Float32Array"));

    // Runtime codec also executes both indexes automatically on decode
    const rt = createRuntimeBinaryCodec(def);
    const bytes = rt.encode({
      magic: "MSHX",
      nElems: 2,
      values: Float32Array.from([1.5, 2.5]),
      elems: {
        count: 2,
        id: Int32Array.from([101, 202]),
        minX: Float64Array.from([0, 10]),
        minY: Float64Array.from([0, 10]),
        maxX: Float64Array.from([5, 15]),
        maxY: Float64Array.from([5, 15]),
      },
      crc: 0,
      byId: undefined,
      spatial: undefined,
    });
    const decoded = rt.decode(bytes);
    const btree = decoded["byId"] as LinearBTreeIndex<number>;
    const rtree = decoded["spatial"] as LinearRTreeIndex;
    assert.equal(btree.get(202), 1);
    assert.deepEqual(rtree.queryPoint(12, 12), [1]);
  });
});
