// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Binary CAE & Multiphysics Format Codecs:
 *  - Binary & Zlib-Compressed VTU DataArray Encoder/Decoder
 *  - NetCDF Classic (`CDF\x01`) / Exodus II Binary Encoder & Decoder
 *  - HDF5 / CGNS Superblock Signature Detector (`\x89HDF\r\n\x1a\n`)
 *  - COMSOL Multiphysics (`.mph`) ZIP Archive Packager & Parser
 *  - ANSYS Fluent (`.cas`) Scheme S-Expression Parser
 */

import {
  codec,
  containerDeclaration,
  createRuntimeBinaryCodec,
  defineBinaryCodec,
  LinearBTreeIndex,
  LinearRTreeIndex,
  traverseOnDiskBTree,
  type BinaryCodecDefinition,
  type BinaryScalarKind,
  type SpatialBox,
} from "@modelscript/dsl";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { extractFirstElementText, extractXmlElements } from "../biochem/xml-utils.js";

export { traverseOnDiskBTree };

// ── 1. Binary VTU DataArray (DSL-Compiled Raw & Zlib-Compressed Base64) ─

export type VtuNumericType = "Float32" | "Float64" | "Int32";

function vtuScalarMeta(dataType: VtuNumericType): { scalar: BinaryScalarKind; elemSize: number } {
  if (dataType === "Float32") return { scalar: "f32", elemSize: 4 };
  if (dataType === "Float64") return { scalar: "f64", elemSize: 8 };
  return { scalar: "i32", elemSize: 4 };
}

function makeVtuRawCodec(dataType: VtuNumericType) {
  const { scalar, elemSize } = vtuScalarMeta(dataType);
  return defineBinaryCodec({
    name: `vtu_raw_${dataType.toLowerCase()}`,
    endian: "le",
    root: codec.struct({
      byteLen: codec.u32(),
      values: codec.typedArray(scalar, codec.expr.div("byteLen", elemSize), "le"),
    }),
  });
}

function makeVtuZlibCodec(dataType: VtuNumericType) {
  const { scalar, elemSize } = vtuScalarMeta(dataType);
  return defineBinaryCodec({
    name: `vtu_zlib_${dataType.toLowerCase()}`,
    endian: "le",
    root: codec.struct({
      numBlocks: codec.u32(),
      blockSize: codec.u32(),
      lastBlockSize: codec.u32(),
      compressedSize: codec.u32(),
      values: codec.compressed(
        "zlib",
        "compressedSize",
        codec.typedArray(scalar, codec.expr.div("lastBlockSize", elemSize), "le"),
      ),
    }),
  });
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeBinaryVtuArray(
  values: readonly number[] | Float32Array | Float64Array | Int32Array,
  dataType: VtuNumericType,
  compressed = false,
): string {
  const typed =
    dataType === "Float32"
      ? values instanceof Float32Array
        ? values
        : Float32Array.from(values)
      : dataType === "Float64"
        ? values instanceof Float64Array
          ? values
          : Float64Array.from(values)
        : values instanceof Int32Array
          ? values
          : Int32Array.from(values);

  const innerDef = compressed ? makeVtuZlibCodec(dataType) : makeVtuRawCodec(dataType);
  const b64Rt = createRuntimeBinaryCodec(
    defineBinaryCodec({
      name: `${innerDef.name}_b64`,
      endian: "le",
      root: codec.struct({
        payload: codec.base64(0, innerDef.root),
      }),
    }),
  );

  const rawBytesLen = typed.byteLength;
  const outBytes = b64Rt.encode({
    payload: compressed
      ? { numBlocks: 1, blockSize: rawBytesLen, lastBlockSize: rawBytesLen, compressedSize: 0, values: typed }
      : { byteLen: rawBytesLen, values: typed },
  });
  return textDecoder.decode(outBytes);
}

export function decodeBinaryVtuArray(
  base64: string,
  dataType: VtuNumericType,
  compressed = false,
): Float32Array | Float64Array | Int32Array {
  const b64Bytes = textEncoder.encode(base64.trim());
  const { scalar, elemSize } = vtuScalarMeta(dataType);

  if (!compressed) {
    const rawDef = makeVtuRawCodec(dataType);
    const rt = createRuntimeBinaryCodec(
      defineBinaryCodec({
        name: `${rawDef.name}_b64`,
        endian: "le",
        root: codec.struct({
          payload: codec.base64(b64Bytes.byteLength, rawDef.root),
        }),
      }),
    );
    const dec = rt.decode(b64Bytes);
    return (dec["payload"] as { values: Float32Array | Float64Array | Int32Array }).values;
  }

  // Decode Base64 first via DSL header codec to inspect multi-block VTK zlib framing
  const rawFrameRt = createRuntimeBinaryCodec(
    defineBinaryCodec({
      name: "vtu_zlib_frame",
      endian: "le",
      root: codec.struct({
        hdr: codec.base64(
          b64Bytes.byteLength,
          codec.struct({
            numBlocks: codec.u32(),
            blockSize: codec.u32(),
            lastBlockSize: codec.u32(),
            blockCompSizes: codec.typedArray("u32", "numBlocks", "le"),
            compressedBlocks: codec.bytes(
              // Remaining compressed payload handled per block below when numBlocks > 1
              0,
            ),
          }),
        ),
      }),
    }),
  );

  // Fast path: single-block VTU compressed stream (native codec.base64 + codec.compressed)
  const binary = Uint8Array.from(Buffer.from(base64.trim(), "base64"));
  if (binary.byteLength < 16) throw new Error("Compressed VTU DataArray header too short.");
  const numBlocks = new DataView(binary.buffer, binary.byteOffset, 4).getUint32(0, true);

  if (numBlocks === 1) {
    const zDef = makeVtuZlibCodec(dataType);
    const rt = createRuntimeBinaryCodec(
      defineBinaryCodec({
        name: `${zDef.name}_b64`,
        endian: "le",
        root: codec.struct({
          payload: codec.base64(b64Bytes.byteLength, zDef.root),
        }),
      }),
    );
    const dec = rt.decode(b64Bytes);
    return (dec["payload"] as { values: Float32Array | Float64Array | Int32Array }).values;
  }

  // Multi-block VTU stream: decode header sizes + each compressed block via DSL compressed codec
  const headerObj = rawFrameRt.decode(b64Bytes)["hdr"] as {
    blockSize: number;
    lastBlockSize: number;
    blockCompSizes: Uint32Array;
  };
  let offset = (3 + numBlocks) * 4;
  const parts: Array<Float32Array | Float64Array | Int32Array> = [];
  let totalElems = 0;
  for (let b = 0; b < numBlocks; b++) {
    const cSize = headerObj.blockCompSizes[b]!;
    const uSize = b === numBlocks - 1 ? headerObj.lastBlockSize : headerObj.blockSize;
    const elemCount = Math.floor(uSize / elemSize);
    const blockRt = createRuntimeBinaryCodec(
      defineBinaryCodec({
        name: `vtu_zlib_blk_${b}`,
        endian: "le",
        root: codec.struct({
          block: codec.compressed("zlib", cSize, codec.typedArray(scalar, elemCount, "le")),
        }),
      }),
    );
    const blkDec = blockRt.decode(binary.subarray(offset, offset + cSize))["block"] as
      Float32Array | Float64Array | Int32Array;
    parts.push(blkDec);
    totalElems += blkDec.length;
    offset += cSize;
  }
  const merged =
    dataType === "Float32"
      ? new Float32Array(totalElems)
      : dataType === "Float64"
        ? new Float64Array(totalElems)
        : new Int32Array(totalElems);
  let pos = 0;
  for (const p of parts) {
    merged.set(p as never, pos);
    pos += p.length;
  }
  return merged;
}

// ── 2. NetCDF Classic (CDF\x01) / Exodus II & HDF5/CGNS Detector ────────

export interface NetcdfClassicDimension {
  name: string;
  length: number;
}

export interface NetcdfClassicVariable {
  name: string;
  dimensions: string[];
  type: "int" | "float" | "double";
  values: number[];
}

export interface NetcdfClassicDataset {
  dimensions: NetcdfClassicDimension[];
  variables: NetcdfClassicVariable[];
}

const NC_DIMENSION = 10;
const NC_VARIABLE = 11;
const NC_INT = 4;
const NC_FLOAT = 5;
const NC_DOUBLE = 6;

function pad4(n: number): number {
  return Math.ceil(n / 4) * 4;
}

const NC_STRING_CODEC = codec.struct({
  len: codec.u32(),
  textBytes: codec.bytes("len"),
  _pad: codec.align(4),
});

export const NETCDF_CLASSIC_HEADER_CODEC: BinaryCodecDefinition = defineBinaryCodec({
  name: "netcdf_classic_header",
  endian: "be",
  root: codec.struct({
    magic: codec.magic("CDF\x01"),
    numrecs: codec.u32(),
    dimTag: codec.u32(),
    dimCount: codec.u32(),
    dims: codec.when(
      "dimTag",
      "==",
      NC_DIMENSION,
      codec.repeat(
        "dimCount",
        codec.struct({
          name: NC_STRING_CODEC,
          length: codec.u32(),
        }),
      ),
    ),
    gattTag: codec.u32(),
    gattCount: codec.u32(),
    varTag: codec.u32(),
    varCount: codec.u32(),
    vars: codec.when(
      "varTag",
      "==",
      NC_VARIABLE,
      codec.repeat(
        "varCount",
        codec.struct({
          name: NC_STRING_CODEC,
          ndims: codec.u32(),
          dimIds: codec.typedArray("u32", "ndims", "be"),
          vattTag: codec.u32(),
          vattCount: codec.u32(),
          ncType: codec.u32(),
          vsize: codec.u32(),
          begin: codec.u32(),
        }),
      ),
    ),
  }),
});

const netcdfHeaderRuntime = createRuntimeBinaryCodec(NETCDF_CLASSIC_HEADER_CODEC);

function encodeNcStrStruct(s: string): { len: number; textBytes: Uint8Array; _pad: undefined } {
  const b = textEncoder.encode(s);
  return { len: b.byteLength, textBytes: b, _pad: undefined };
}

function decodeNcStrStruct(obj: { textBytes: Uint8Array }): string {
  return textDecoder.decode(obj.textBytes);
}

export function encodeNetcdfClassic(dataset: NetcdfClassicDataset): Uint8Array {
  const dimIndex = new Map<string, number>();
  dataset.dimensions.forEach((d, idx) => dimIndex.set(d.name, idx));

  const varBlocks: Uint8Array[] = [];
  const baseHeaderInput = {
    magic: "CDF\x01",
    numrecs: 0,
    dimTag: dataset.dimensions.length > 0 ? NC_DIMENSION : 0,
    dimCount: dataset.dimensions.length,
    dims: dataset.dimensions.map((d) => ({ name: encodeNcStrStruct(d.name), length: d.length })),
    gattTag: 0,
    gattCount: 0,
    varTag: dataset.variables.length > 0 ? NC_VARIABLE : 0,
    varCount: dataset.variables.length,
    vars: dataset.variables.map((v, idx) => {
      const scalar: BinaryScalarKind = v.type === "int" ? "i32" : v.type === "float" ? "f32" : "f64";
      const ncType = v.type === "int" ? NC_INT : v.type === "float" ? NC_FLOAT : NC_DOUBLE;
      const elemSize = v.type === "double" ? 8 : 4;
      const vsize = pad4(v.values.length * elemSize);

      const blkRt = createRuntimeBinaryCodec(
        defineBinaryCodec({
          name: `nc_var_enc_${idx}`,
          endian: "be",
          root: codec.struct({
            values: codec.typedArray(scalar, v.values.length, "be"),
            _pad: codec.align(4),
          }),
        }),
      );
      const rawArr =
        v.type === "int"
          ? Int32Array.from(v.values, (x) => Math.trunc(x))
          : v.type === "float"
            ? Float32Array.from(v.values)
            : Float64Array.from(v.values);
      varBlocks.push(blkRt.encode({ values: rawArr, _pad: undefined }));

      return {
        name: encodeNcStrStruct(v.name),
        ndims: v.dimensions.length,
        dimIds: Uint32Array.from(v.dimensions.map((dn) => dimIndex.get(dn) ?? 0)),
        vattTag: 0,
        vattCount: 0,
        ncType,
        vsize,
        begin: 0,
      };
    }),
  };

  const placeholderHdr = netcdfHeaderRuntime.encode(baseHeaderInput);
  let cursor = placeholderHdr.byteLength;
  for (let i = 0; i < baseHeaderInput.vars.length; i++) {
    baseHeaderInput.vars[i]!.begin = cursor;
    cursor += varBlocks[i]!.byteLength;
  }

  const finalHdr = netcdfHeaderRuntime.encode(baseHeaderInput);
  const out = new Uint8Array(cursor);
  out.set(finalHdr, 0);
  let writeOff = finalHdr.byteLength;
  for (const blk of varBlocks) {
    out.set(blk, writeOff);
    writeOff += blk.byteLength;
  }
  return out;
}

export function decodeNetcdfClassic(bytes: Uint8Array): NetcdfClassicDataset {
  if (bytes.length < 24 || bytes[0] !== 0x43 || bytes[1] !== 0x44 || bytes[2] !== 0x46 || bytes[3] !== 0x01) {
    throw new Error("Invalid NetCDF classic header (expected CDF\\x01).");
  }
  const hdr = netcdfHeaderRuntime.decode(bytes);
  const gattTag = Number(hdr["gattTag"] ?? 0);
  const gattCount = Number(hdr["gattCount"] ?? 0);
  if (gattTag !== 0 && gattCount > 0) {
    throw new Error("NetCDF global attributes decoding not supported in minimal reader.");
  }

  const rawDims = (hdr["dims"] as Array<{ name: { textBytes: Uint8Array }; length: number }> | undefined) ?? [];
  const dimensions: NetcdfClassicDimension[] = rawDims.map((d) => ({
    name: decodeNcStrStruct(d.name),
    length: d.length,
  }));

  const rawVars =
    (hdr["vars"] as
      | Array<{
          name: { textBytes: Uint8Array };
          dimIds: Uint32Array;
          ncType: number;
          vsize: number;
          begin: number;
        }>
      | undefined) ?? [];

  const variables: NetcdfClassicVariable[] = rawVars.map((rv, idx) => {
    const dimNames = Array.from(rv.dimIds, (id, dIdx) => dimensions[id]?.name ?? `dim_${dIdx}`);
    const type: NetcdfClassicVariable["type"] =
      rv.ncType === NC_INT ? "int" : rv.ncType === NC_FLOAT ? "float" : "double";
    const scalar: BinaryScalarKind = type === "int" ? "i32" : type === "float" ? "f32" : "f64";
    const elemSize = type === "double" ? 8 : 4;
    const maxElems = Math.floor(Math.max(0, bytes.byteLength - rv.begin) / elemSize);
    const count = Math.min(Math.floor(rv.vsize / elemSize), maxElems);

    const varRt = createRuntimeBinaryCodec(
      defineBinaryCodec({
        name: `nc_var_dec_${idx}`,
        endian: "be",
        root: codec.struct({
          values: codec.atOffset(rv.begin, codec.typedArray(scalar, count, "be")),
        }),
      }),
    );
    const decodedArr = varRt.decode(bytes)["values"] as ArrayLike<number>;
    return {
      name: decodeNcStrStruct(rv.name),
      dimensions: dimNames,
      type,
      values: Array.from(decodedArr),
    };
  });

  return { dimensions, variables };
}

export function detectHdf5Superblock(bytes: Uint8Array): boolean {
  const sig = [0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < sig.length) return false;
  return sig.every((b, idx) => bytes[idx] === b);
}

/**
 * Encodes N-dimensional HDF5 chunk coordinates into fixed-width sortable B+Tree keys.
 */
export function encodeHdf5ChunkKey(coords: readonly number[]): string {
  return coords.map((c) => String(Math.max(0, Math.trunc(c))).padStart(10, "0")).join(":");
}

export interface Hdf5ChunkBTreeIndex {
  readonly tree: LinearBTreeIndex<string>;
  lookup(coords: readonly number[]): number | undefined;
}

/**
 * Builds a linear-memory B+Tree directory mapping N-dimensional HDF5 dataset chunk
 * coordinates to file byte offsets using `@modelscript/dsl`'s `LinearBTreeIndex`.
 */
export function createHdf5ChunkBTreeIndex(
  chunks: ReadonlyArray<{ coords: readonly number[]; byteOffset: number }>,
): Hdf5ChunkBTreeIndex {
  const keys = chunks.map((c) => encodeHdf5ChunkKey(c.coords));
  const vals = chunks.map((c) => c.byteOffset);
  const tree = new LinearBTreeIndex<string>(64).build(keys, vals);
  return {
    tree,
    lookup: (coords: readonly number[]) => tree.get(encodeHdf5ChunkKey(coords)),
  };
}

/**
 * Builds a 3D packed STR R-Tree spatial index over VTU unstructured-grid cell AABBs
 * for O(log N) cell picking, box queries, and ray intersection.
 */
export function buildVtuSpatialIndex(
  points: Float32Array | Float64Array,
  connectivity: Int32Array | Uint32Array,
  offsets: Int32Array | Uint32Array,
): LinearRTreeIndex {
  const boxes: SpatialBox[] = [];
  let start = 0;
  for (let cellIdx = 0; cellIdx < offsets.length; cellIdx++) {
    const end = offsets[cellIdx]!;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let k = start; k < end; k++) {
      const pIdx = connectivity[k]!;
      const x = points[pIdx * 3]!;
      const y = points[pIdx * 3 + 1]!;
      const z = points[pIdx * 3 + 2]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    if (start < end) {
      boxes.push({ index: cellIdx, minX, minY, maxX, maxY, minZ, maxZ });
    }
    start = end;
  }
  return new LinearRTreeIndex(3, 16).build(boxes);
}

// Declarative Protocol & Container Specs (Modbus RTU, USTAR, OASIS)

export const MODBUS_RTU_CODEC: BinaryCodecDefinition = defineBinaryCodec({
  name: "modbus_rtu_adu",
  endian: "be",
  root: codec.struct({
    slaveId: codec.u8(),
    functionCode: codec.u8(),
    startAddress: codec.u16(),
    quantity: codec.u16(),
    crc: codec.checksum("crc16-modbus", { start: 0 }, "u16", { endian: "le" }),
  }),
});

export const USTAR_HEADER_CODEC: BinaryCodecDefinition = defineBinaryCodec({
  name: "ustar_header",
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

export const OASIS_HEADER_CODEC: BinaryCodecDefinition = defineBinaryCodec({
  name: "oasis_header",
  endian: "le",
  root: codec.struct({
    magic: codec.magic("%SEMI-OASIS\r\n"),
    recordType: codec.u8(),
    version: codec.lenPrefixedStr("uleb128"),
    unit: codec.u8(),
  }),
});

export const COMSOL_MPH_CONTAINER_DECL = containerDeclaration({
  extensions: [".mph"],
  manifestPath: "modelinfo.xml",
  extract: (data, toolkit) => {
    const entries = toolkit.zip.entries(data);
    const infoXml = toolkit.zip.readText(data, "modelinfo.xml");
    const modelXml = toolkit.zip.readText(data, "model.xml");
    const manifestEntry =
      infoXml !== null
        ? { path: "modelinfo.xml", content: infoXml, language: "xml" }
        : modelXml !== null
          ? { path: "model.xml", content: modelXml, language: "xml" }
          : undefined;
    return {
      ...(manifestEntry ? { manifest: manifestEntry } : {}),
      entries: entries.map((e) => ({
        path: e.name,
        size: e.size,
        read: () => toolkit.zip.read(data, e.name),
        readText: () => toolkit.zip.readText(data, e.name),
      })),
    };
  },
});

// ── 3. COMSOL Multiphysics (.mph) ZIP Archive Codec ─────────────────────

export interface ComsolMphModel {
  title: string;
  version: string;
  parameters: Record<string, string>;
  physicsInterfaces: string[];
  studies: string[];
}

export function packComsolMphArchive(model: ComsolMphModel): Uint8Array {
  const infoXml = `<?xml version="1.0" encoding="UTF-8"?>\n<modelinfo version="${model.version}" title="${model.title}" />\n`;
  const paramLines = Object.entries(model.parameters)
    .map(([k, v]) => `    <param name="${k}" expr="${v}" />`)
    .join("\n");
  const physLines = model.physicsInterfaces.map((p) => `    <physics tag="${p}" />`).join("\n");
  const studyLines = model.studies.map((s) => `    <study tag="${s}" />`).join("\n");
  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>\n<model>\n  <parameters>\n${paramLines}\n  </parameters>\n  <physicsList>\n${physLines}\n  </physicsList>\n  <studies>\n${studyLines}\n  </studies>\n</model>\n`;

  return zipSync({
    "modelinfo.xml": strToU8(infoXml),
    "model.xml": strToU8(modelXml),
  });
}

export function parseComsolMphArchive(bytes: Uint8Array): ComsolMphModel {
  const files = unzipSync(bytes);
  const infoXml = files["modelinfo.xml"] ? strFromU8(files["modelinfo.xml"]) : "";
  const modelXml = files["model.xml"] ? strFromU8(files["model.xml"]) : "";

  const infoEl = extractXmlElements(infoXml, "modelinfo")[0];
  const title = infoEl?.attrs["title"] ?? extractFirstElementText(infoXml, "title") ?? "COMSOL Model";
  const version = infoEl?.attrs["version"] ?? "6.2";

  const parameters: Record<string, string> = {};
  for (const p of extractXmlElements(modelXml, "param")) {
    if (p.attrs["name"]) parameters[p.attrs["name"]!] = p.attrs["expr"] ?? p.attrs["value"] ?? "";
  }
  const physicsInterfaces = extractXmlElements(modelXml, "physics").map(
    (p) => p.attrs["tag"] ?? p.attrs["type"] ?? "phys",
  );
  const studies = extractXmlElements(modelXml, "study").map((s) => s.attrs["tag"] ?? s.attrs["type"] ?? "std1");

  return { title, version, parameters, physicsInterfaces, studies };
}

// ── 4. ANSYS Fluent (.cas) Scheme S-Expression Parser ───────────────────

export interface FluentCaseSummary {
  comments: string[];
  dimension: number;
  nodeZones: Array<{ zoneId: number; firstIndex: number; lastIndex: number }>;
  cellZones: Array<{ zoneId: number; firstIndex: number; lastIndex: number; elemType: number }>;
  faceZones: Array<{ zoneId: number; firstIndex: number; lastIndex: number; bcType: number }>;
  boundaryLabels: Array<{ zoneId: number; bcType: string; name: string }>;
}

export function parseFluentCaseSexpr(text: string): FluentCaseSummary {
  const comments: string[] = [];
  let dimension = 3;
  const nodeZones: FluentCaseSummary["nodeZones"] = [];
  const cellZones: FluentCaseSummary["cellZones"] = [];
  const faceZones: FluentCaseSummary["faceZones"] = [];
  const boundaryLabels: FluentCaseSummary["boundaryLabels"] = [];

  let m: RegExpExecArray | null;
  const cmtRe = /\(\s*0\s+"([^"]*)"\s*\)/g;
  while ((m = cmtRe.exec(text)) !== null) comments.push(m[1]!);

  const dimM = /\(\s*2\s+(\d+)\s*\)/.exec(text);
  if (dimM) dimension = Number(dimM[1]);

  const nodeRe = /\(\s*10\s+\(\s*([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)/g;
  while ((m = nodeRe.exec(text)) !== null) {
    const zid = Number.parseInt(m[1]!, 16);
    if (zid > 0) {
      nodeZones.push({
        zoneId: zid,
        firstIndex: Number.parseInt(m[2]!, 16),
        lastIndex: Number.parseInt(m[3]!, 16),
      });
    }
  }

  const cellRe = /\(\s*12\s+\(\s*([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+\d+\s+([0-9a-fA-F]+)/g;
  while ((m = cellRe.exec(text)) !== null) {
    const zid = Number.parseInt(m[1]!, 16);
    if (zid > 0) {
      cellZones.push({
        zoneId: zid,
        firstIndex: Number.parseInt(m[2]!, 16),
        lastIndex: Number.parseInt(m[3]!, 16),
        elemType: Number.parseInt(m[4]!, 16),
      });
    }
  }

  const faceRe = /\(\s*13\s+\(\s*([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)\s+([0-9a-fA-F]+)/g;
  while ((m = faceRe.exec(text)) !== null) {
    const zid = Number.parseInt(m[1]!, 16);
    if (zid > 0) {
      faceZones.push({
        zoneId: zid,
        firstIndex: Number.parseInt(m[2]!, 16),
        lastIndex: Number.parseInt(m[3]!, 16),
        bcType: Number.parseInt(m[4]!, 16),
      });
    }
  }

  const bcRe = /\(\s*39\s+\(\s*(\d+)\s+([^\s)]+)\s+([^\s)]+)/g;
  while ((m = bcRe.exec(text)) !== null) {
    boundaryLabels.push({
      zoneId: Number(m[1]),
      bcType: m[2]!,
      name: m[3]!.replace(/^"|"$/g, ""),
    });
  }

  return { comments, dimension, nodeZones, cellZones, faceZones, boundaryLabels };
}
