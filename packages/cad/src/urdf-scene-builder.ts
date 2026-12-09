// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Zero-Dependency STL/OBJ Mesh Loader & Robotics Animation Binding Builder.
 *
 * Parses binary/ASCII `.stl` and Wavefront `.obj` link meshes and generates
 * `AnimationBinding[]` connecting `DAEBuilder` 6-DOF link trajectories,
 * ground-reaction contact force vectors (`vectorCoordinates`), and servo
 * winding temperature heatmaps (`color`) to `AnimationController`.
 */

import type { AnimationBinding } from "./animation-controller.js";

export interface LoadedMeshBuffers {
  vertices: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

export interface ObjMeshGroup extends LoadedMeshBuffers {
  name: string;
  materialName?: string | undefined;
  color?: [number, number, number, number] | undefined;
}

export interface RobotSceneInput {
  linkNames: string[];
  baseLinkName?: string | undefined;
  contactNames?: string[] | undefined;
  servoJointNames?: string[] | undefined;
  prefix?: string | undefined;
}

/**
 * Parses an ASCII or binary `.stl` file into indexed triangle buffers.
 */
export function parseStlMesh(input: Uint8Array | string): LoadedMeshBuffers {
  if (typeof input === "string") {
    return parseAsciiStl(input);
  }
  // Heuristic: ASCII STL starts with "solid" and contains "facet normal"
  const head = new TextDecoder().decode(input.subarray(0, Math.min(256, input.length)));
  if (head.trimStart().startsWith("solid") && head.includes("facet")) {
    return parseAsciiStl(new TextDecoder().decode(input));
  }
  return parseBinaryStl(input);
}

function parseBinaryStl(bytes: Uint8Array): LoadedMeshBuffers {
  if (bytes.byteLength < 84) {
    return { vertices: new Float32Array(0), normals: new Float32Array(0), indices: new Uint32Array(0) };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const triCount = view.getUint32(80, true);
  const maxTris = Math.min(triCount, Math.floor((bytes.byteLength - 84) / 50));

  const vertices = new Float32Array(maxTris * 9);
  const normals = new Float32Array(maxTris * 9);
  const indices = new Uint32Array(maxTris * 3);

  let offset = 84;
  for (let t = 0; t < maxTris; t++) {
    const nx = view.getFloat32(offset, true);
    const ny = view.getFloat32(offset + 4, true);
    const nz = view.getFloat32(offset + 8, true);
    offset += 12;
    for (let v = 0; v < 3; v++) {
      const idx = t * 9 + v * 3;
      vertices[idx] = view.getFloat32(offset, true);
      vertices[idx + 1] = view.getFloat32(offset + 4, true);
      vertices[idx + 2] = view.getFloat32(offset + 8, true);
      normals[idx] = nx;
      normals[idx + 1] = ny;
      normals[idx + 2] = nz;
      indices[t * 3 + v] = t * 3 + v;
      offset += 12;
    }
    offset += 2; // attribute byte count
  }
  return { vertices, normals, indices };
}

function parseAsciiStl(text: string): LoadedMeshBuffers {
  const verts: number[] = [];
  const norms: number[] = [];
  let currentNormal: [number, number, number] = [0, 0, 1];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("facet normal")) {
      const parts = line.split(/\s+/);
      currentNormal = [
        Number.parseFloat(parts[2] ?? "0") || 0,
        Number.parseFloat(parts[3] ?? "0") || 0,
        Number.parseFloat(parts[4] ?? "1") || 0,
      ];
    } else if (line.startsWith("vertex")) {
      const parts = line.split(/\s+/);
      verts.push(
        Number.parseFloat(parts[1] ?? "0") || 0,
        Number.parseFloat(parts[2] ?? "0") || 0,
        Number.parseFloat(parts[3] ?? "0") || 0,
      );
      norms.push(currentNormal[0], currentNormal[1], currentNormal[2]);
    }
  }

  const count = Math.floor(verts.length / 3);
  const indices = new Uint32Array(count);
  for (let i = 0; i < count; i++) indices[i] = i;
  return {
    vertices: new Float32Array(verts),
    normals: new Float32Array(norms),
    indices,
  };
}

function computeTriangleNormal(
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
): [number, number, number] {
  const ax = p1[0] - p0[0];
  const ay = p1[1] - p0[1];
  const az = p1[2] - p0[2];
  const bx = p2[0] - p0[0];
  const by = p2[1] - p0[1];
  const bz = p2[2] - p0[2];
  const nx = ay * bz - az * by;
  const ny = az * bx - ax * bz;
  const nz = ax * by - ay * bx;
  const len = Math.hypot(nx, ny, nz);
  if (len > 1e-12) {
    return [nx / len, ny / len, nz / len];
  }
  return [0, 0, 1];
}

function resolveObjIndex(raw: string | undefined, length: number): number {
  if (!raw) return -1;
  const idx = Number.parseInt(raw, 10);
  if (!Number.isFinite(idx) || idx === 0) return -1;
  const resolved = idx < 0 ? length + idx : idx - 1;
  return resolved >= 0 && resolved < length ? resolved : -1;
}

function appendObjFaceTriangles(
  faceVerts: readonly string[],
  rawPositions: readonly [number, number, number][],
  rawNormals: readonly [number, number, number][],
  verts: number[],
  norms: number[],
): void {
  for (let i = 1; i + 1 < faceVerts.length; i++) {
    const triTokens = [faceVerts[0]!, faceVerts[i]!, faceVerts[i + 1]!] as const;
    const triPos: [number, number, number][] = [];
    const triNorm: ([number, number, number] | undefined)[] = [];

    for (const token of triTokens) {
      const [vStr, , vnStr] = token.split("/");
      const vIdx = resolveObjIndex(vStr, rawPositions.length);
      const pos: [number, number, number] = vIdx >= 0 ? rawPositions[vIdx]! : [0, 0, 0];
      triPos.push(pos);
      const vnIdx = resolveObjIndex(vnStr, rawNormals.length);
      triNorm.push(vnIdx >= 0 ? rawNormals[vnIdx] : undefined);
    }

    const needsFaceNormal = !triNorm[0] || !triNorm[1] || !triNorm[2];
    const faceNormal = needsFaceNormal
      ? computeTriangleNormal(triPos[0]!, triPos[1]!, triPos[2]!)
      : ([0, 0, 1] as [number, number, number]);

    for (let k = 0; k < 3; k++) {
      const p = triPos[k]!;
      const n = triNorm[k] ?? faceNormal;
      verts.push(p[0], p[1], p[2]);
      norms.push(n[0], n[1], n[2]);
    }
  }
}

function finalizeBuffers(verts: number[], norms: number[]): LoadedMeshBuffers {
  const count = Math.floor(verts.length / 3);
  const indices = new Uint32Array(count);
  for (let i = 0; i < count; i++) indices[i] = i;
  return {
    vertices: new Float32Array(verts),
    normals: new Float32Array(norms),
    indices,
  };
}

function parseMtlColors(mtlText: string): Map<string, [number, number, number, number]> {
  const colors = new Map<string, [number, number, number, number]>();
  let currentMat: string | null = null;
  let kd: [number, number, number] | null = null;
  let alpha = 1;

  const flush = () => {
    if (currentMat && kd) {
      colors.set(currentMat, [kd[0], kd[1], kd[2], alpha]);
    }
  };

  for (const rawLine of mtlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];
    if (cmd === "newmtl" && parts.length >= 2) {
      flush();
      currentMat = line.slice(6).trim();
      kd = null;
      alpha = 1;
    } else if (cmd === "Kd" && parts.length >= 4) {
      const r = Number.parseFloat(parts[1]!);
      const g = Number.parseFloat(parts[2]!);
      const b = Number.parseFloat(parts[3]!);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        kd = [r, g, b];
      }
    } else if (cmd === "d" && parts.length >= 2) {
      const d = Number.parseFloat(parts[1]!);
      if (Number.isFinite(d)) alpha = Math.max(0, Math.min(1, d));
    } else if (cmd === "Tr" && parts.length >= 2) {
      const tr = Number.parseFloat(parts[1]!);
      if (Number.isFinite(tr)) alpha = Math.max(0, Math.min(1, 1 - tr));
    }
  }
  flush();
  return colors;
}

/**
 * Extracts `mtllib` filenames referenced in a Wavefront `.obj` source string.
 */
export function extractObjMtllibNames(text: string): string[] {
  const names: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^mtllib\s+/i.test(line)) {
      const name = line.replace(/^mtllib\s+/i, "").trim();
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/**
 * Parses a Wavefront `.obj` mesh into triangle buffers, supporting positive 1-based and
 * negative relative indices (`idx < 0 ? arr.length + idx : idx - 1`) and computing true
 * per-triangle cross-product normals whenever `vn` entries are absent.
 */
export function parseObjMesh(text: string): LoadedMeshBuffers {
  const rawPositions: [number, number, number][] = [];
  const rawNormals: [number, number, number][] = [];
  const verts: number[] = [];
  const norms: number[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === "v" && parts.length >= 4) {
      rawPositions.push([
        Number.parseFloat(parts[1]!) || 0,
        Number.parseFloat(parts[2]!) || 0,
        Number.parseFloat(parts[3]!) || 0,
      ]);
    } else if (parts[0] === "vn" && parts.length >= 4) {
      rawNormals.push([
        Number.parseFloat(parts[1]!) || 0,
        Number.parseFloat(parts[2]!) || 0,
        Number.parseFloat(parts[3]!) || 0,
      ]);
    } else if (parts[0] === "f" && parts.length >= 4) {
      appendObjFaceTriangles(parts.slice(1), rawPositions, rawNormals, verts, norms);
    }
  }

  return finalizeBuffers(verts, norms);
}

/**
 * Parses a Wavefront `.obj` document into per-object / per-material triangle groups,
 * preserving shared 1-based and negative relative vertex indices across `o`/`g` blocks
 * and optionally resolving diffuse RGBA colors from companion `.mtl` text.
 */
export function parseObjMeshGroups(text: string, options?: { defaultName?: string; mtlText?: string }): ObjMeshGroup[] {
  const rawPositions: [number, number, number][] = [];
  const rawNormals: [number, number, number][] = [];
  const defaultName = options?.defaultName?.trim() || "ObjMesh";
  const mtlColors = options?.mtlText ? parseMtlColors(options.mtlText) : undefined;

  let currentObjectName: string | undefined;
  let currentGroupName: string | undefined;
  let currentMaterialName: string | undefined;

  interface MutableGroup {
    name: string;
    materialName?: string | undefined;
    verts: number[];
    norms: number[];
  }
  const groups = new Map<string, MutableGroup>();

  const getActiveGroup = (): MutableGroup => {
    const groupBase =
      (currentGroupName && currentGroupName !== "default" ? currentGroupName : undefined) ||
      currentObjectName ||
      currentGroupName ||
      defaultName;
    const key = `${groupBase}\0${currentMaterialName ?? ""}`;
    let existing = groups.get(key);
    if (!existing) {
      existing = {
        name: groupBase,
        materialName: currentMaterialName,
        verts: [],
        norms: [],
      };
      groups.set(key, existing);
    }
    return existing;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];
    if (cmd === "v" && parts.length >= 4) {
      rawPositions.push([
        Number.parseFloat(parts[1]!) || 0,
        Number.parseFloat(parts[2]!) || 0,
        Number.parseFloat(parts[3]!) || 0,
      ]);
    } else if (cmd === "vn" && parts.length >= 4) {
      rawNormals.push([
        Number.parseFloat(parts[1]!) || 0,
        Number.parseFloat(parts[2]!) || 0,
        Number.parseFloat(parts[3]!) || 0,
      ]);
    } else if (cmd === "o" && parts.length >= 2) {
      currentObjectName = line.slice(1).trim() || undefined;
      currentGroupName = undefined;
    } else if (cmd === "g" && parts.length >= 2) {
      currentGroupName = line.slice(1).trim() || undefined;
    } else if (cmd === "usemtl" && parts.length >= 2) {
      currentMaterialName = line.slice(6).trim() || undefined;
    } else if (cmd === "f" && parts.length >= 4) {
      const grp = getActiveGroup();
      appendObjFaceTriangles(parts.slice(1), rawPositions, rawNormals, grp.verts, grp.norms);
    }
  }

  const out: ObjMeshGroup[] = [];
  for (const grp of groups.values()) {
    if (grp.verts.length === 0) continue;
    const buffers = finalizeBuffers(grp.verts, grp.norms);
    const color = grp.materialName ? mtlColors?.get(grp.materialName) : undefined;
    out.push({
      name: grp.name,
      ...(grp.materialName ? { materialName: grp.materialName } : {}),
      ...(color ? { color } : {}),
      ...buffers,
    });
  }
  return out;
}

function parseXmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrText)) !== null) {
    attrs[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? "";
  }
  return attrs;
}

function parseFloatList(text: string): number[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(/\s+/);
  const out: number[] = [];
  for (const s of parts) {
    const v = Number.parseFloat(s);
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

function parseIntList(text: string): number[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(/\s+/);
  const out: number[] = [];
  for (const s of parts) {
    const v = Number.parseInt(s, 10);
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

/**
 * Parses a COLLADA (`.dae`) XML document's `<geometry><mesh>` `<float_array>` sources and
 * `<triangles>`, `<polylist>`, or `<polygons>` primitives into indexed triangle buffers
 * (`vertices`, `normals`, `indices`). Computes per-triangle cross-product normals when
 * explicit `NORMAL` sources are not provided.
 */
export function parseColladaMesh(xmlText: string): LoadedMeshBuffers {
  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const vertexDedupe = new Map<string, number>();

  const emitVertex = (p: readonly [number, number, number], n: readonly [number, number, number]): number => {
    const key = `${p[0]},${p[1]},${p[2]}|${n[0]},${n[1]},${n[2]}`;
    const existing = vertexDedupe.get(key);
    if (existing !== undefined) return existing;
    const idx = Math.floor(vertices.length / 3);
    vertices.push(p[0], p[1], p[2]);
    normals.push(n[0], n[1], n[2]);
    vertexDedupe.set(key, idx);
    return idx;
  };

  // Strip XML comments before scanning tags
  let cleanXml = xmlText;
  let prevXml: string;
  do {
    prevXml = cleanXml;
    cleanXml = cleanXml.replace(/<!--[\s\S]*?-->/g, "");
  } while (cleanXml !== prevXml);
  const meshRe = /<mesh\b[^>]*>([\s\S]*?)<\/mesh>/gi;
  let meshMatch: RegExpExecArray | null;

  while ((meshMatch = meshRe.exec(cleanXml)) !== null) {
    const meshBody = meshMatch[1] ?? "";

    // 1. Parse <source id="..."> -> { floats, stride }
    const sources = new Map<string, { floats: number[]; stride: number }>();
    const sourceRe = /<source\b([^>]*)>([\s\S]*?)<\/source>/gi;
    let srcMatch: RegExpExecArray | null;
    while ((srcMatch = sourceRe.exec(meshBody)) !== null) {
      const attrs = parseXmlAttrs(srcMatch[1] ?? "");
      const id = attrs["id"];
      if (!id) continue;
      const body = srcMatch[2] ?? "";
      const floatArrayMatch = /<float_array\b[^>]*>([\s\S]*?)<\/float_array>/i.exec(body);
      if (!floatArrayMatch) continue;
      const floats = parseFloatList(floatArrayMatch[1] ?? "");
      const accessorMatch = /<accessor\b([^>]*)/i.exec(body);
      const accessorAttrs = accessorMatch ? parseXmlAttrs(accessorMatch[1] ?? "") : {};
      const stride = Math.max(1, Number.parseInt(accessorAttrs["stride"] ?? "3", 10) || 3);
      sources.set(id, { floats, stride });
    }

    // 2. Parse <vertices id="..."> -> { positionSourceId, normalSourceId }
    const verticesMap = new Map<string, { positionSourceId?: string; normalSourceId?: string }>();
    const verticesRe = /<vertices\b([^>]*)>([\s\S]*?)<\/vertices>/gi;
    let vertMatch: RegExpExecArray | null;
    while ((vertMatch = verticesRe.exec(meshBody)) !== null) {
      const attrs = parseXmlAttrs(vertMatch[1] ?? "");
      const id = attrs["id"];
      if (!id) continue;
      const body = vertMatch[2] ?? "";
      const entry: { positionSourceId?: string; normalSourceId?: string } = {};
      const inputRe = /<input\b([^>]*)\/?>/gi;
      let inMatch: RegExpExecArray | null;
      while ((inMatch = inputRe.exec(body)) !== null) {
        const inAttrs = parseXmlAttrs(inMatch[1] ?? "");
        const semantic = (inAttrs["semantic"] ?? "").toUpperCase();
        const refId = (inAttrs["source"] ?? "").replace(/^#/, "");
        if (!refId) continue;
        if (semantic === "POSITION") entry.positionSourceId = refId;
        else if (semantic === "NORMAL") entry.normalSourceId = refId;
      }
      verticesMap.set(id, entry);
    }

    const readVec3 = (
      src: { floats: number[]; stride: number } | undefined,
      idx: number,
    ): [number, number, number] | undefined => {
      if (!src || idx < 0) return undefined;
      const base = idx * src.stride;
      if (base + 2 >= src.floats.length) return undefined;
      return [src.floats[base]!, src.floats[base + 1]!, src.floats[base + 2]!];
    };

    // 3. Parse <triangles>, <polylist>, and <polygons>
    const primRe = /<(triangles|polylist|polygons)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    let primMatch: RegExpExecArray | null;
    while ((primMatch = primRe.exec(meshBody)) !== null) {
      const primKind = primMatch[1]!.toLowerCase();
      const primBody = primMatch[3] ?? "";

      let posOffset = -1;
      let posSource: { floats: number[]; stride: number } | undefined;
      let normOffset = -1;
      let normSource: { floats: number[]; stride: number } | undefined;
      let maxOffset = -1;

      const inputRe = /<input\b([^>]*)\/?>/gi;
      let inMatch: RegExpExecArray | null;
      while ((inMatch = inputRe.exec(primBody)) !== null) {
        const inAttrs = parseXmlAttrs(inMatch[1] ?? "");
        const semantic = (inAttrs["semantic"] ?? "").toUpperCase();
        const refId = (inAttrs["source"] ?? "").replace(/^#/, "");
        const offset = Number.parseInt(inAttrs["offset"] ?? "0", 10);
        const effOffset = Number.isFinite(offset) && offset >= 0 ? offset : 0;
        if (effOffset > maxOffset) maxOffset = effOffset;

        if (semantic === "VERTEX") {
          const vEntry = verticesMap.get(refId);
          posOffset = effOffset;
          if (vEntry?.positionSourceId) {
            posSource = sources.get(vEntry.positionSourceId);
          }
          if (vEntry?.normalSourceId && normOffset === -1) {
            normOffset = effOffset;
            normSource = sources.get(vEntry.normalSourceId);
          }
        } else if (semantic === "POSITION" && posOffset === -1) {
          posOffset = effOffset;
          posSource = sources.get(refId);
        } else if (semantic === "NORMAL") {
          normOffset = effOffset;
          normSource = sources.get(refId);
        }
      }

      if (!posSource || posOffset < 0) continue;
      const stride = Math.max(1, maxOffset + 1);

      const emitPolygonFromTupleIndices = (pVals: number[], startTuple: number, vertexCount: number): void => {
        if (vertexCount < 3) return;
        for (let k = 1; k + 1 < vertexCount; k++) {
          const tupleIds = [startTuple, startTuple + k, startTuple + k + 1] as const;
          const triPos: [number, number, number][] = [];
          const triNorm: ([number, number, number] | undefined)[] = [];
          let valid = true;

          for (const t of tupleIds) {
            const base = t * stride;
            const pIdx = pVals[base + posOffset];
            const pos = pIdx !== undefined ? readVec3(posSource, pIdx) : undefined;
            if (!pos) {
              valid = false;
              break;
            }
            triPos.push(pos);
            const nIdx = normOffset >= 0 ? pVals[base + normOffset] : undefined;
            triNorm.push(nIdx !== undefined ? readVec3(normSource, nIdx) : undefined);
          }
          if (!valid) continue;

          const needsFaceNormal = !triNorm[0] || !triNorm[1] || !triNorm[2];
          const faceNormal = needsFaceNormal
            ? computeTriangleNormal(triPos[0]!, triPos[1]!, triPos[2]!)
            : ([0, 0, 1] as [number, number, number]);

          for (let v = 0; v < 3; v++) {
            const outIdx = emitVertex(triPos[v]!, triNorm[v] ?? faceNormal);
            indices.push(outIdx);
          }
        }
      };

      if (primKind === "polygons") {
        const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
        let pm: RegExpExecArray | null;
        while ((pm = pRe.exec(primBody)) !== null) {
          const pVals = parseIntList(pm[1] ?? "");
          const vCount = Math.floor(pVals.length / stride);
          emitPolygonFromTupleIndices(pVals, 0, vCount);
        }
      } else {
        const pMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(primBody);
        if (!pMatch) continue;
        const pVals = parseIntList(pMatch[1] ?? "");
        const totalTuples = Math.floor(pVals.length / stride);

        if (primKind === "polylist") {
          const vcMatch = /<vcount\b[^>]*>([\s\S]*?)<\/vcount>/i.exec(primBody);
          const vcounts = vcMatch ? parseIntList(vcMatch[1] ?? "") : [];
          if (vcounts.length > 0) {
            let cursor = 0;
            for (const vc of vcounts) {
              if (cursor + vc > totalTuples) break;
              emitPolygonFromTupleIndices(pVals, cursor, vc);
              cursor += vc;
            }
          } else {
            for (let t = 0; t + 2 < totalTuples; t += 3) {
              emitPolygonFromTupleIndices(pVals, t, 3);
            }
          }
        } else {
          // triangles
          for (let t = 0; t + 2 < totalTuples; t += 3) {
            emitPolygonFromTupleIndices(pVals, t, 3);
          }
        }
      }
    }
  }

  return {
    vertices: new Float32Array(vertices),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
  };
}

/**
 * Builds `AnimationBinding[]` for 6-DOF robot links, ground-reaction force vectors,
 * and servo thermal color overlays compatible with `AnimationController`.
 */
export function buildRobotAnimationBindings(input: RobotSceneInput): AnimationBinding[] {
  const p = input.prefix ?? "";
  const bindings: AnimationBinding[] = [];

  for (const linkName of input.linkNames) {
    if (linkName === "world") continue;
    bindings.push({
      componentName: linkName,
      bindings: [
        { property: "position", index: 0, variable: `${p}${linkName}.x`, unit: "m" },
        { property: "position", index: 1, variable: `${p}${linkName}.y`, unit: "m" },
        { property: "position", index: 2, variable: `${p}${linkName}.z`, unit: "m" },
      ],
    });
  }

  if (input.contactNames) {
    for (const cName of input.contactNames) {
      bindings.push({
        componentName: `${cName}_force_arrow`,
        bindings: [
          { property: "vectorCoordinates", index: 0, variable: `${p}${cName}.fx`, scaleFactor: 0.02 },
          { property: "vectorCoordinates", index: 1, variable: `${p}${cName}.fy`, scaleFactor: 0.02 },
          { property: "vectorCoordinates", index: 2, variable: `${p}${cName}.fz`, scaleFactor: 0.02 },
        ],
      });
    }
  }

  if (input.servoJointNames) {
    for (const jName of input.servoJointNames) {
      bindings.push({
        componentName: `${jName}_servo_thermal`,
        bindings: [{ property: "color", index: 0, variable: `${p}${jName}.T_winding`, scaleFactor: 1 / 373.15 }],
      });
    }
  }

  return bindings;
}
