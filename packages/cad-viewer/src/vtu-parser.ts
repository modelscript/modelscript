// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * VTU (VTK XML Unstructured Grid) Parser
 *
 * Parses VTK XML format (.vtu) files into typed arrays suitable for
 * Three.js BufferGeometry rendering with scalar field overlays.
 *
 * Supports:
 *   - ASCII and Base64-encoded binary data
 *   - Point data (per-node scalars/vectors)
 *   - Cell data (per-element scalars/vectors)
 *   - Multiple named data arrays (fields)
 *
 * Reference: https://vtk.org/Wiki/VTK_XML_Formats
 */

// ── Types ───────────────────────────────────────────────────────

export interface VtuField {
  name: string;
  association: "point" | "cell";
  numComponents: number;
  data: Float32Array;
  range: [number, number]; // [min, max]
}

export interface VtuParseResult {
  positions: Float32Array;
  indices: Uint32Array;
  normals: Float32Array | null;
  numPoints: number;
  numCells: number;
  fields: VtuField[];
  bounds: [number, number, number, number, number, number]; // xmin,xmax,ymin,ymax,zmin,zmax
  cellDataArrays?: Record<string, { values: Float32Array; numComponents: number }>;
}

// ── Parser ──────────────────────────────────────────────────────

interface XmlLikeElement {
  getAttribute(name: string): string | null;
  textContent: string | null;
  querySelector(selector: string): XmlLikeElement | null;
  querySelectorAll(selector: string): XmlLikeElement[];
}

function createHeadlessVtuDoc(xmlString: string): XmlLikeElement {
  const parseAttrs = (attrText: string): Record<string, string> => {
    const attrs: Record<string, string> = {};
    const re = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(attrText)) !== null) {
      attrs[m[1]!] = m[2]!;
    }
    return attrs;
  };

  const makeEl = (attrStr: string, inner: string): XmlLikeElement => {
    const attrs = parseAttrs(attrStr);
    return {
      getAttribute: (name: string) => attrs[name] ?? null,
      textContent: inner.replace(/<[^>]+>/g, " "),
      querySelector(selector: string): XmlLikeElement | null {
        const all = this.querySelectorAll(selector);
        return all[0] ?? null;
      },
      querySelectorAll(selector: string): XmlLikeElement[] {
        const parts = selector
          .split(">")
          .map((s) => s.trim())
          .filter(Boolean);
        if (parts.length === 0) return [];
        if (parts.length > 1) {
          const first = this.querySelector(parts[0]!);
          if (!first) return [];
          return first.querySelectorAll(parts.slice(1).join(" > "));
        }
        const targetTag = parts[0]!;
        const results: XmlLikeElement[] = [];
        const tagRe = new RegExp(`<${targetTag}(\\s[^>]*)?>([\\s\\S]*?)<\\/${targetTag}>`, "g");
        let match: RegExpExecArray | null;
        while ((match = tagRe.exec(inner)) !== null) {
          results.push(makeEl(match[1] || "", match[2] || ""));
        }
        return results;
      },
    };
  };

  return makeEl("", xmlString);
}

/**
 * Parse a VTU XML string into geometry + field data.
 */
export function parseVtu(xmlString: string): VtuParseResult {
  const doc: XmlLikeElement =
    typeof DOMParser !== "undefined"
      ? (new DOMParser().parseFromString(xmlString, "application/xml") as unknown as XmlLikeElement)
      : createHeadlessVtuDoc(xmlString);

  const parseError = doc.querySelector("parsererror");
  if (parseError) {
    throw new Error(`VTU XML parse error: ${parseError.textContent}`);
  }

  const vtkFile = doc.querySelector("VTKFile");
  const byteOrder = (vtkFile?.getAttribute("byte_order") || "LittleEndian").toLowerCase();
  const isLittleEndian = byteOrder !== "bigendian";
  const headerType = (vtkFile?.getAttribute("header_type") || "UInt32").toLowerCase();
  const headerSize = headerType === "uint64" ? 8 : 4;
  const binarySpec: VtuBinarySpec = { isLittleEndian, headerSize };

  const piece =
    doc.querySelector("UnstructuredGrid > Piece") ??
    doc.querySelector("PolyData > Piece") ??
    doc.querySelector("Piece");
  if (!piece) {
    throw new Error("No <Piece> element found in VTU file");
  }

  let numPoints = parseInt(piece.getAttribute("NumberOfPoints") || "0", 10);
  const rawNumCells = piece.getAttribute("NumberOfCells") ?? piece.getAttribute("NumberOfPolys") ?? "0";
  let numCells = parseInt(rawNumCells, 10);

  if (numPoints === 0) {
    throw new Error("VTU file contains no points");
  }

  // ── Parse points ──
  const pointsNode = piece.querySelector("Points > DataArray");
  if (!pointsNode) throw new Error("No Points DataArray found");
  const positions = parseDataArray(pointsNode, numPoints * 3, binarySpec);
  if (numPoints === 0 && positions.length >= 3) {
    numPoints = Math.floor(positions.length / 3);
  }

  // ── Parse cells ──
  const cellsNode = piece.querySelector("Cells") ?? piece.querySelector("Polys");
  let indices: Uint32Array;
  let cellConnectivity: Float32Array | null = null;
  let cellOffsets: Float32Array | null = null;

  if (cellsNode) {
    const connectivityNode = Array.from(cellsNode.querySelectorAll("DataArray")).find(
      (da) => da.getAttribute("Name") === "connectivity",
    );
    const offsetsNode = Array.from(cellsNode.querySelectorAll("DataArray")).find(
      (da) => da.getAttribute("Name") === "offsets",
    );
    const typesNode = Array.from(cellsNode.querySelectorAll("DataArray")).find(
      (da) => da.getAttribute("Name") === "types",
    );

    if (connectivityNode && offsetsNode && typesNode) {
      const triRes = triangulateFromVtkCells(connectivityNode, offsetsNode, typesNode, numCells, binarySpec);
      indices = triRes.indices;
      cellConnectivity = triRes.connectivity;
      cellOffsets = triRes.offsets;
      if (numCells === 0) numCells = triRes.offsets.length;
    } else if (connectivityNode && offsetsNode) {
      const triRes = triangulateFromPolyOffsets(connectivityNode, offsetsNode, numCells, binarySpec);
      indices = triRes.indices;
      cellConnectivity = triRes.connectivity;
      cellOffsets = triRes.offsets;
      if (numCells === 0) numCells = triRes.offsets.length;
    } else if (connectivityNode) {
      // Assume all triangles if no offsets/types
      const conn = parseDataArray(connectivityNode, numCells > 0 ? numCells * 3 : undefined, binarySpec);
      indices = new Uint32Array(conn);
      cellConnectivity = conn;
      if (numCells === 0) numCells = Math.floor(conn.length / 3);
    } else {
      indices = new Uint32Array(0);
    }
  } else {
    indices = new Uint32Array(0);
  }

  // ── Parse fields ──
  const fields: VtuField[] = [];

  // Point data
  const pointDataNode = piece.querySelector("PointData");
  if (pointDataNode) {
    for (const da of Array.from(pointDataNode.querySelectorAll("DataArray"))) {
      const field = parseFieldDataArray(da, numPoints, "point", binarySpec);
      if (field) fields.push(field);
    }
  }

  // Cell data
  const cellDataArrays: Record<string, { values: Float32Array; numComponents: number }> = {};
  const cellDataNode = piece.querySelector("CellData");
  if (cellDataNode) {
    for (const da of Array.from(cellDataNode.querySelectorAll("DataArray"))) {
      const field = parseFieldDataArray(da, numCells, "cell", binarySpec);
      if (field) {
        fields.push(field);
        cellDataArrays[field.name] = {
          values: field.data,
          numComponents: field.numComponents,
        };
        // Promote CellData to a vertex-averaged point field when no PointData with the same name exists
        if (!fields.some((f) => f.association === "point" && f.name === field.name)) {
          const promoted = promoteCellFieldToPointField(field, numPoints, numCells, cellConnectivity, cellOffsets);
          if (promoted) fields.push(promoted);
        }
      }
    }
  }

  // ── Compute bounds ──
  let xmin = Infinity,
    xmax = -Infinity;
  let ymin = Infinity,
    ymax = -Infinity;
  let zmin = Infinity,
    zmax = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!,
      y = positions[i + 1]!,
      z = positions[i + 2]!;
    if (x < xmin) xmin = x;
    if (x > xmax) xmax = x;
    if (y < ymin) ymin = y;
    if (y > ymax) ymax = y;
    if (z < zmin) zmin = z;
    if (z > zmax) zmax = z;
  }

  // ── Compute normals ──
  const normals = computeNormals(positions, indices);

  return {
    positions: new Float32Array(positions),
    indices,
    normals,
    numPoints,
    numCells,
    fields,
    bounds: [xmin, xmax, ymin, ymax, zmin, zmax],
    cellDataArrays,
  };
}

// ── Helpers ─────────────────────────────────────────────────────

interface VtuBinarySpec {
  isLittleEndian: boolean;
  headerSize: 4 | 8;
}

const DEFAULT_BINARY_SPEC: VtuBinarySpec = { isLittleEndian: true, headerSize: 4 };

function decodeVtkBase64(cleaned: string): Uint8Array {
  // Handle both single Base64 stream and concatenated VTK [header][payload] Base64 chunks
  if (/=+[^=]/.test(cleaned)) {
    const chunks = cleaned.match(/[^=]+=*/g) ?? [];
    const decodedChunks = chunks.map((c) => atob(c));
    const totalLen = decodedChunks.reduce((acc, s) => acc + s.length, 0);
    const bytes = new Uint8Array(totalLen);
    let offset = 0;
    for (const s of decodedChunks) {
      for (let i = 0; i < s.length; i++) {
        bytes[offset++] = s.charCodeAt(i);
      }
    }
    return bytes;
  }
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function parseDataArray(
  node: XmlLikeElement,
  expectedLength?: number,
  binarySpec: VtuBinarySpec = DEFAULT_BINARY_SPEC,
): Float32Array {
  const format = (node.getAttribute("format") || "ascii").toLowerCase();
  const dataType = node.getAttribute("type") || "Float32";
  const text = (node.textContent || "").trim();

  if (format === "ascii") {
    if (!text) return new Float32Array(expectedLength ?? 0);
    const values = text.split(/\s+/).map(Number);
    const len = expectedLength ?? values.length;
    const arr = new Float32Array(len);
    for (let i = 0; i < Math.min(values.length, len); i++) {
      arr[i] = values[i]!;
    }
    return arr;
  } else if (format === "binary") {
    const rawBytes = decodeVtkBase64(text.replace(/\s+/g, ""));
    const { isLittleEndian, headerSize } = binarySpec;
    if (rawBytes.length <= headerSize) return new Float32Array(expectedLength ?? 0);

    const headerDv = new DataView(rawBytes.buffer, rawBytes.byteOffset, headerSize);
    const declaredPayloadBytes =
      headerSize === 8 ? Number(headerDv.getBigUint64(0, isLittleEndian)) : headerDv.getUint32(0, isLittleEndian);
    const availableBytes = rawBytes.length - headerSize;
    const byteLength =
      Number.isFinite(declaredPayloadBytes) && declaredPayloadBytes > 0 && declaredPayloadBytes <= availableBytes
        ? declaredPayloadBytes
        : availableBytes;

    const buffer = new ArrayBuffer(byteLength);
    new Uint8Array(buffer).set(rawBytes.subarray(headerSize, headerSize + byteLength));
    const dv = new DataView(buffer);

    switch (dataType) {
      case "Float64": {
        const count = Math.floor(byteLength / 8);
        if (isLittleEndian) {
          return new Float32Array(new Float64Array(buffer, 0, count));
        }
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = dv.getFloat64(i * 8, false);
        return out;
      }
      case "Int32": {
        const count = Math.floor(byteLength / 4);
        if (isLittleEndian) return new Float32Array(new Int32Array(buffer, 0, count));
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = dv.getInt32(i * 4, false);
        return out;
      }
      case "UInt32": {
        const count = Math.floor(byteLength / 4);
        if (isLittleEndian) return new Float32Array(new Uint32Array(buffer, 0, count));
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = dv.getUint32(i * 4, false);
        return out;
      }
      case "Int16": {
        const count = Math.floor(byteLength / 2);
        if (isLittleEndian) return new Float32Array(new Int16Array(buffer, 0, count));
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = dv.getInt16(i * 2, false);
        return out;
      }
      case "UInt16": {
        const count = Math.floor(byteLength / 2);
        if (isLittleEndian) return new Float32Array(new Uint16Array(buffer, 0, count));
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = dv.getUint16(i * 2, false);
        return out;
      }
      case "Int8":
        return new Float32Array(new Int8Array(buffer));
      case "UInt8":
        return new Float32Array(new Uint8Array(buffer));
      case "Int64":
      case "UInt64": {
        const count = Math.floor(byteLength / 8);
        const out = new Float32Array(count);
        const isSigned = dataType === "Int64";
        for (let i = 0; i < count; i++) {
          const val = isSigned ? dv.getBigInt64(i * 8, isLittleEndian) : dv.getBigUint64(i * 8, isLittleEndian);
          out[i] = Number(val);
        }
        return out;
      }
      case "Float32":
      default: {
        const count = Math.floor(byteLength / 4);
        if (isLittleEndian) return new Float32Array(buffer, 0, count);
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = dv.getFloat32(i * 4, false);
        return out;
      }
    }
  }

  // Fallback: try parsing as ASCII
  const values = text ? text.split(/\s+/).map(Number) : [];
  return new Float32Array(values);
}

function promoteCellFieldToPointField(
  cellField: VtuField,
  numPoints: number,
  numCells: number,
  connectivity: Float32Array | null,
  offsets: Float32Array | null,
): VtuField | null {
  if (!connectivity || connectivity.length === 0 || numPoints === 0 || numCells === 0) return null;
  const nc = cellField.numComponents;
  const pointData = new Float32Array(numPoints * nc);
  const counts = new Uint32Array(numPoints);

  for (let c = 0; c < numCells; c++) {
    const start = offsets ? (c === 0 ? 0 : Math.round(offsets[c - 1]!)) : c * 3;
    const end = offsets ? Math.round(offsets[c]!) : (c + 1) * 3;
    for (let idx = start; idx < end && idx < connectivity.length; idx++) {
      const ptIdx = Math.round(connectivity[idx]!);
      if (ptIdx >= 0 && ptIdx < numPoints) {
        for (let k = 0; k < nc; k++) {
          pointData[ptIdx * nc + k] = (pointData[ptIdx * nc + k] ?? 0) + (cellField.data[c * nc + k] ?? 0);
        }
        counts[ptIdx] = (counts[ptIdx] ?? 0) + 1;
      }
    }
  }

  let min = Infinity;
  let max = -Infinity;
  for (let p = 0; p < numPoints; p++) {
    const cnt = counts[p] || 1;
    if (nc === 1) {
      const v = (pointData[p] ?? 0) / cnt;
      pointData[p] = v;
      if (v < min) min = v;
      if (v > max) max = v;
    } else {
      let magSq = 0;
      for (let k = 0; k < nc; k++) {
        const v = (pointData[p * nc + k] ?? 0) / cnt;
        pointData[p * nc + k] = v;
        magSq += v * v;
      }
      const mag = Math.sqrt(magSq);
      if (mag < min) min = mag;
      if (mag > max) max = mag;
    }
  }

  return {
    name: cellField.name,
    association: "point",
    numComponents: nc,
    data: pointData,
    range: [Number.isFinite(min) ? min : 0, Number.isFinite(max) ? max : 1],
  };
}

function parseFieldDataArray(
  node: XmlLikeElement,
  numEntities: number,
  association: "point" | "cell",
  binarySpec: VtuBinarySpec = DEFAULT_BINARY_SPEC,
): VtuField | null {
  const name = node.getAttribute("Name");
  if (!name) return null;

  const numComponents = parseInt(node.getAttribute("NumberOfComponents") || "1", 10);
  const data = parseDataArray(node, numEntities * numComponents, binarySpec);

  // Compute range (ignoring non-finite entries)
  let min = Infinity,
    max = -Infinity;
  if (numComponents === 1) {
    for (let i = 0; i < data.length; i++) {
      const v = data[i]!;
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  } else {
    // For vectors, compute magnitude range
    for (let i = 0; i < data.length; i += numComponents) {
      let magSq = 0;
      let valid = true;
      for (let c = 0; c < numComponents; c++) {
        const comp = data[i + c]!;
        if (!Number.isFinite(comp)) {
          valid = false;
          break;
        }
        magSq += comp * comp;
      }
      if (!valid) continue;
      const mag = Math.sqrt(magSq);
      if (mag < min) min = mag;
      if (mag > max) max = mag;
    }
  }

  return {
    name,
    association,
    numComponents,
    data,
    range: [Number.isFinite(min) ? min : 0, Number.isFinite(max) ? max : 0],
  };
}

function triangulateFromPolyOffsets(
  connectivityNode: XmlLikeElement,
  offsetsNode: XmlLikeElement,
  numPolys: number,
  binarySpec: VtuBinarySpec = DEFAULT_BINARY_SPEC,
): { indices: Uint32Array; connectivity: Float32Array; offsets: Float32Array } {
  const offsets = parseDataArray(offsetsNode, numPolys > 0 ? numPolys : undefined, binarySpec);
  const effectivePolys = numPolys > 0 ? numPolys : offsets.length;
  const totalConn = effectivePolys > 0 ? Math.round(offsets[effectivePolys - 1] ?? 0) : 0;
  const connectivity = parseDataArray(connectivityNode, totalConn > 0 ? totalConn : undefined, binarySpec);

  const surfaceTriangles: number[] = [];
  for (let i = 0; i < effectivePolys; i++) {
    const start = i === 0 ? 0 : Math.round(offsets[i - 1]!);
    const end = Math.round(offsets[i]!);
    const cellSize = end - start;
    if (cellSize >= 3) {
      const v0 = Math.round(connectivity[start]!);
      for (let j = 1; j < cellSize - 1; j++) {
        surfaceTriangles.push(v0, Math.round(connectivity[start + j]!), Math.round(connectivity[start + j + 1]!));
      }
    }
  }

  return {
    indices: new Uint32Array(surfaceTriangles),
    connectivity,
    offsets,
  };
}

function triangulateFromVtkCells(
  connectivityNode: XmlLikeElement,
  offsetsNode: XmlLikeElement,
  typesNode: XmlLikeElement,
  numCells: number,
  binarySpec: VtuBinarySpec = DEFAULT_BINARY_SPEC,
): { indices: Uint32Array; connectivity: Float32Array; offsets: Float32Array } {
  const offsets = parseDataArray(offsetsNode, numCells > 0 ? numCells : undefined, binarySpec);
  const effectiveCells = numCells > 0 ? numCells : offsets.length;
  const totalConn = effectiveCells > 0 ? Math.round(offsets[effectiveCells - 1] ?? 0) : 0;
  const connectivity = parseDataArray(connectivityNode, totalConn > 0 ? totalConn : undefined, binarySpec);
  const types = parseDataArray(typesNode, effectiveCells, binarySpec);

  const surfaceTriangles: number[] = [];
  const volumeFaces = new Map<string, { corners: number[]; count: number }>();

  const addVolumeFace = (corners: number[]) => {
    const key = [...corners].sort((a, b) => a - b).join(",");
    const existing = volumeFaces.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      volumeFaces.set(key, { corners, count: 1 });
    }
  };

  for (let i = 0; i < effectiveCells; i++) {
    const start = i === 0 ? 0 : Math.round(offsets[i - 1]!);
    const end = Math.round(offsets[i]!);
    const cellSize = end - start;
    const cellType = Math.round(types[i]!);

    // VTK cell types: 5 = triangle, 9 = quad, 10/24 = tetra, 12/25 = hex, 13/26 = wedge, 14/27 = pyramid
    if ((cellType === 5 || cellType === 22) && cellSize >= 3) {
      surfaceTriangles.push(
        Math.round(connectivity[start]!),
        Math.round(connectivity[start + 1]!),
        Math.round(connectivity[start + 2]!),
      );
    } else if ((cellType === 9 || cellType === 23) && cellSize >= 4) {
      const v0 = Math.round(connectivity[start]!);
      const v1 = Math.round(connectivity[start + 1]!);
      const v2 = Math.round(connectivity[start + 2]!);
      const v3 = Math.round(connectivity[start + 3]!);
      surfaceTriangles.push(v0, v1, v2, v0, v2, v3);
    } else if ((cellType === 10 || cellType === 24) && cellSize >= 4) {
      // Tetrahedron → 4 outward-oriented faces
      const a = Math.round(connectivity[start]!);
      const b = Math.round(connectivity[start + 1]!);
      const c = Math.round(connectivity[start + 2]!);
      const d = Math.round(connectivity[start + 3]!);
      addVolumeFace([a, c, b]);
      addVolumeFace([a, b, d]);
      addVolumeFace([b, c, d]);
      addVolumeFace([a, d, c]);
    } else if ((cellType === 12 || cellType === 25) && cellSize >= 8) {
      // Hexahedron → 6 outward quad faces
      const v0 = Math.round(connectivity[start]!);
      const v1 = Math.round(connectivity[start + 1]!);
      const v2 = Math.round(connectivity[start + 2]!);
      const v3 = Math.round(connectivity[start + 3]!);
      const v4 = Math.round(connectivity[start + 4]!);
      const v5 = Math.round(connectivity[start + 5]!);
      const v6 = Math.round(connectivity[start + 6]!);
      const v7 = Math.round(connectivity[start + 7]!);
      addVolumeFace([v0, v3, v2, v1]);
      addVolumeFace([v4, v5, v6, v7]);
      addVolumeFace([v0, v1, v5, v4]);
      addVolumeFace([v1, v2, v6, v5]);
      addVolumeFace([v2, v3, v7, v6]);
      addVolumeFace([v3, v0, v4, v7]);
    } else if ((cellType === 13 || cellType === 26) && cellSize >= 6) {
      // Wedge / Prism → 2 triangles + 3 quads
      const v0 = Math.round(connectivity[start]!);
      const v1 = Math.round(connectivity[start + 1]!);
      const v2 = Math.round(connectivity[start + 2]!);
      const v3 = Math.round(connectivity[start + 3]!);
      const v4 = Math.round(connectivity[start + 4]!);
      const v5 = Math.round(connectivity[start + 5]!);
      addVolumeFace([v0, v2, v1]);
      addVolumeFace([v3, v4, v5]);
      addVolumeFace([v0, v1, v4, v3]);
      addVolumeFace([v1, v2, v5, v4]);
      addVolumeFace([v2, v0, v3, v5]);
    } else if ((cellType === 14 || cellType === 27) && cellSize >= 5) {
      // Pyramid → 1 quad base + 4 triangle sides
      const v0 = Math.round(connectivity[start]!);
      const v1 = Math.round(connectivity[start + 1]!);
      const v2 = Math.round(connectivity[start + 2]!);
      const v3 = Math.round(connectivity[start + 3]!);
      const v4 = Math.round(connectivity[start + 4]!);
      addVolumeFace([v0, v3, v2, v1]);
      addVolumeFace([v0, v1, v4]);
      addVolumeFace([v1, v2, v4]);
      addVolumeFace([v2, v3, v4]);
      addVolumeFace([v3, v0, v4]);
    } else if (cellSize >= 3) {
      // Generic polygon → fan triangulation
      const v0 = Math.round(connectivity[start]!);
      for (let j = 1; j < cellSize - 1; j++) {
        surfaceTriangles.push(v0, Math.round(connectivity[start + j]!), Math.round(connectivity[start + j + 1]!));
      }
    }
  }

  for (const { corners, count } of volumeFaces.values()) {
    if (count !== 1) continue;
    if (corners.length === 3) {
      surfaceTriangles.push(corners[0]!, corners[1]!, corners[2]!);
    } else if (corners.length === 4) {
      surfaceTriangles.push(corners[0]!, corners[1]!, corners[2]!, corners[0]!, corners[2]!, corners[3]!);
    }
  }

  return {
    indices: new Uint32Array(surfaceTriangles),
    connectivity,
    offsets,
  };
}

function computeNormals(positions: Float32Array, indices: Uint32Array): Float32Array | null {
  if (indices.length === 0) return null;

  const normals = new Float32Array(positions.length);

  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;

    const ax = positions[ia]!,
      ay = positions[ia + 1]!,
      az = positions[ia + 2]!;
    const bx = positions[ib]!,
      by = positions[ib + 1]!,
      bz = positions[ib + 2]!;
    const cx = positions[ic]!,
      cy = positions[ic + 1]!,
      cz = positions[ic + 2]!;

    // Edge vectors
    const e1x = bx - ax,
      e1y = by - ay,
      e1z = bz - az;
    const e2x = cx - ax,
      e2y = cy - ay,
      e2z = cz - az;

    // Cross product
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    // Accumulate
    normals[ia] = normals[ia]! + nx;
    normals[ia + 1] = normals[ia + 1]! + ny;
    normals[ia + 2] = normals[ia + 2]! + nz;
    normals[ib] = normals[ib]! + nx;
    normals[ib + 1] = normals[ib + 1]! + ny;
    normals[ib + 2] = normals[ib + 2]! + nz;
    normals[ic] = normals[ic]! + nx;
    normals[ic + 1] = normals[ic + 1]! + ny;
    normals[ic + 2] = normals[ic + 2]! + nz;
  }

  // Normalize
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.sqrt(normals[i]! ** 2 + normals[i + 1]! ** 2 + normals[i + 2]! ** 2);
    if (len > 0) {
      normals[i] = normals[i]! / len;
      normals[i + 1] = normals[i + 1]! / len;
      normals[i + 2] = normals[i + 2]! / len;
    }
  }

  return normals;
}
