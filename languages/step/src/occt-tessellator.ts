// SPDX-License-Identifier: AGPL-3.0-or-later

import { synthesizeAnalyticStepMeshes } from "./analytic-fallback.js";
import { scanStepEntities, type StepEntity } from "./schema.js";
import {
  computeMeshBoundingBox,
  splitStepArgs,
  type StepFacePatch,
  type StepSolidMesh,
  type StepTessellationOptions,
} from "./step-utils.js";

export interface OcctBrepFaceRange {
  first: number;
  last: number;
  color?: [number, number, number] | number[] | null | undefined;
}

export interface OcctMesh {
  name?: string | undefined;
  color?: [number, number, number] | number[] | undefined;
  fromOcct?: boolean | undefined;
  brep_faces?: OcctBrepFaceRange[] | undefined;
  attributes?:
    | {
        position?: { array?: Float32Array | number[] | undefined } | undefined;
        normal?: { array?: Float32Array | number[] | undefined } | undefined;
      }
    | undefined;
  index?: { array?: Uint32Array | Uint16Array | number[] | undefined } | undefined;
}

export interface OcctTreeNode {
  name?: string | undefined;
  meshes?: number[] | undefined;
  children?: OcctTreeNode[] | undefined;
}

export interface OcctReadResult {
  success?: boolean | undefined;
  meshes?: OcctMesh[] | undefined;
  root?: OcctTreeNode | undefined;
}

export interface OcctInstance {
  ReadStepFile(content: Uint8Array, params: Record<string, unknown> | null): OcctReadResult;
}

type OcctInitializer = (options?: { locateFile?: (path: string) => string }) => Promise<OcctInstance>;

let occtPromise: Promise<OcctInstance | null> | null = null;
let nodeRequire: NodeJS.Require | null = null;

async function getNodeRequire(): Promise<NodeJS.Require | null> {
  if (!nodeRequire) {
    try {
      const nm = await import("node:module");
      if (nm?.createRequire) {
        nodeRequire = nm.createRequire(import.meta.url);
      }
    } catch {}
  }
  return nodeRequire;
}

/**
 * Returns the shared WebAssembly OpenCascade (`occt-import-js`) instance.
 */
export function getOcct(serverDistBase: string | null = null): Promise<OcctInstance | null> {
  if (!occtPromise) {
    occtPromise = (async () => {
      try {
        const mod = (await import("occt-import-js")) as { default?: OcctInitializer } & OcctInitializer;
        const init: OcctInitializer = mod.default || mod;
        const req = await getNodeRequire();
        const rawBase = serverDistBase || (globalThis as { serverDistBase?: string | undefined }).serverDistBase || "";
        const effectiveBase = rawBase.replace(/\/+$/, "");
        return await init({
          locateFile: (path: string) => {
            if (path.endsWith(".wasm")) {
              if (effectiveBase) {
                return `${effectiveBase}/${path}`;
              }
              if (
                typeof self !== "undefined" &&
                self.location &&
                self.location.href &&
                !self.location.href.startsWith("blob:")
              ) {
                return new URL(path, self.location.href).href;
              }
              if (req?.resolve) {
                try {
                  return req.resolve("occt-import-js/dist/" + path);
                } catch {}
              }
            }
            return path;
          },
        });
      } catch (e) {
        console.error("[step] Failed to load occt-import-js:", e);
        occtPromise = null;
        return null;
      }
    })();
  }
  return occtPromise;
}

function parseStepString(s: string | undefined): string {
  if (!s) return "";
  const t = s.trim();
  if (t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

function parseRefList(s: string | undefined): string[] {
  if (!s) return [];
  const t = s.trim();
  const inner = t.startsWith("(") && t.endsWith(")") ? t.slice(1, -1).trim() : t;
  if (!inner) return [];
  return splitStepArgs(inner).filter((tok) => tok.startsWith("#"));
}

interface ParsedStepFaceMeta {
  faceId: string;
  faceName?: string | undefined;
  surfaceId: string;
  surfaceType: string;
  sameSense: boolean;
}

/**
 * Extracts ordered B-Rep face metadata (names, surface types) from STEP Part-21 text
 * so OCCT `brep_faces` retain original `ADVANCED_FACE` labels and surface types for CAE meshing.
 */
function extractStepFaceMetadata(stepText: string): {
  solidNames: string[];
  facesBySolid: ParsedStepFaceMeta[][];
  allFaces: ParsedStepFaceMeta[];
  allSurfaceTypes: string[];
} {
  const entities = new Map<string, StepEntity>();
  for (const ent of scanStepEntities(stepText)) {
    entities.set(ent.id, ent);
  }

  const allFaces: ParsedStepFaceMeta[] = [];
  const facesBySolid: ParsedStepFaceMeta[][] = [];
  const solidNames: string[] = [];
  const surfaceTypeSet = new Set<string>();

  const parseFace = (faceId: string): ParsedStepFaceMeta | null => {
    const faceEnt = entities.get(faceId);
    if (!faceEnt) return null;
    const fArgs = splitStepArgs(faceEnt.args);
    const faceName = parseStepString(fArgs[0]) || undefined;
    const surfaceId = fArgs[2] ?? "";
    const surfEnt = entities.get(surfaceId);
    const surfaceType = surfEnt?.type ?? "UNKNOWN";
    if (surfEnt?.type) surfaceTypeSet.add(surfEnt.type);
    const sameSense = (fArgs[3] ?? ".T.").trim().toUpperCase() !== ".F.";
    return { faceId, faceName, surfaceId, surfaceType, sameSense };
  };

  for (const ent of entities.values()) {
    if (ent.type === "MANIFOLD_SOLID_BREP" || ent.type === "BREP_WITH_VOIDS" || ent.type === "FACETED_BREP") {
      const args = splitStepArgs(ent.args);
      const name = parseStepString(args[0]) || ent.id;
      const shellRefs = [args[1], ...parseRefList(args[2])].filter((r): r is string => Boolean(r && r.startsWith("#")));
      const solidFaces: ParsedStepFaceMeta[] = [];
      for (const shellId of shellRefs) {
        const shellEnt = entities.get(shellId);
        if (!shellEnt) continue;
        const sArgs = splitStepArgs(shellEnt.args);
        for (const faceId of parseRefList(sArgs[1])) {
          const meta = parseFace(faceId);
          if (meta) {
            solidFaces.push(meta);
            allFaces.push(meta);
          }
        }
      }
      if (solidFaces.length > 0) {
        solidNames.push(name);
        facesBySolid.push(solidFaces);
      }
    }
  }

  if (allFaces.length === 0) {
    for (const ent of entities.values()) {
      if (ent.type === "ADVANCED_FACE" || ent.type === "FACE_SURFACE") {
        const meta = parseFace(ent.id);
        if (meta) allFaces.push(meta);
      }
    }
  }

  return {
    solidNames,
    facesBySolid,
    allFaces,
    allSurfaceTypes: [...surfaceTypeSet],
  };
}

/**
 * Walks `result.root` from OCCT and assigns hierarchical assembly names onto `meshes[i]`.
 * Preserves intermediate sub-assembly prefixes (e.g. `Head/VisorHood`) when nested so
 * component panels can group and toggle individual parts cleanly.
 */
export function assignOcctNodeNames(root: OcctTreeNode | undefined, meshes: OcctMesh[]): void {
  if (!root || meshes.length === 0) return;

  const assigned: Array<{ mesh: OcctMesh; pathName: string }> = [];
  const counts = new Map<string, number>();

  const hasSingleWrapperRoot = !root.name?.trim() && Array.isArray(root.children) && root.children.length === 1;

  const walk = (node: OcctTreeNode | undefined, ancestorSegments: string[]): void => {
    if (!node || typeof node !== "object") return;
    const rawName = typeof node.name === "string" ? node.name.trim() : "";
    const nextSegments = rawName ? [...ancestorSegments, rawName] : ancestorSegments;
    // Drop single top-level assembly root wrapper if there are deeper sub-assembly/part segments
    const displaySegments = hasSingleWrapperRoot && nextSegments.length > 1 ? nextSegments.slice(1) : nextSegments;
    const pathName = displaySegments.join("/");

    if (Array.isArray(node.meshes)) {
      for (const meshIdx of node.meshes) {
        if (typeof meshIdx !== "number") continue;
        const mesh = meshes[meshIdx];
        if (!mesh || !pathName) continue;
        const existing = mesh.name?.trim() ?? "";
        const effectivePath = !existing
          ? pathName
          : existing === pathName || existing.startsWith(`${pathName}/`)
            ? existing
            : `${pathName}/${existing}`;
        assigned.push({ mesh, pathName: effectivePath });
        counts.set(effectivePath, (counts.get(effectivePath) ?? 0) + 1);
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child, nextSegments);
      }
    }
  };

  walk(root, []);

  const seen = new Map<string, number>();
  for (const { mesh, pathName } of assigned) {
    const total = counts.get(pathName) ?? 1;
    if (total > 1) {
      const idx = (seen.get(pathName) ?? 0) + 1;
      seen.set(pathName, idx);
      mesh.name = `${pathName}_${idx}`;
    } else {
      mesh.name = pathName;
    }
  }
}

function emptySolidMesh(name = "Empty", solidId = "#0"): StepSolidMesh {
  const emptyF = new Float32Array(0);
  const emptyU = new Uint32Array(0);
  return {
    name,
    solidId,
    vertices: emptyF,
    positions: emptyF,
    indices: emptyU,
    normals: emptyF,
    triangleCount: 0,
    vertexCount: 0,
    faceCount: 0,
    faces: [],
    surfaceTypes: [],
    boundingBox: { min: [0, 0, 0], max: [0, 0, 0] },
    isWatertight: false,
    solids: [],
  };
}

function toFloat32Array(arr: Float32Array | number[] | undefined): Float32Array {
  if (!arr) return new Float32Array(0);
  return arr instanceof Float32Array ? arr : new Float32Array(arr);
}

function toUint32Array(arr: Uint32Array | Uint16Array | number[] | undefined): Uint32Array {
  if (!arr) return new Uint32Array(0);
  return arr instanceof Uint32Array ? arr : new Uint32Array(arr);
}

/**
 * Converts a single OCCT mesh into a `StepSolidMesh` with `StepFacePatch` entries extracted from `brep_faces`.
 */
export function occtMeshToStepSolidMesh(
  mesh: OcctMesh,
  solidIndex: number,
  faceMetas?: ParsedStepFaceMeta[],
): StepSolidMesh {
  const name = mesh.name?.trim() || `Solid_${solidIndex + 1}`;
  const solidId = `#${solidIndex + 1}`;
  const vertices = toFloat32Array(mesh.attributes?.position?.array);
  const rawNormals = toFloat32Array(mesh.attributes?.normal?.array);
  const indices = toUint32Array(mesh.index?.array);

  let normals = rawNormals;
  if (normals.length !== vertices.length && vertices.length > 0 && indices.length >= 3) {
    normals = new Float32Array(vertices.length);
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const i0 = indices[t]! * 3;
      const i1 = indices[t + 1]! * 3;
      const i2 = indices[t + 2]! * 3;
      const ux = vertices[i1]! - vertices[i0]!;
      const uy = vertices[i1 + 1]! - vertices[i0 + 1]!;
      const uz = vertices[i1 + 2]! - vertices[i0 + 2]!;
      const vx = vertices[i2]! - vertices[i0]!;
      const vy = vertices[i2 + 1]! - vertices[i0 + 1]!;
      const vz = vertices[i2 + 2]! - vertices[i0 + 2]!;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      for (const vi of [i0, i1, i2]) {
        normals[vi] = nx / len;
        normals[vi + 1] = ny / len;
        normals[vi + 2] = nz / len;
      }
    }
  }

  const triCount = Math.floor(indices.length / 3);
  const faces: StepFacePatch[] = [];
  const surfaceTypes = new Set<string>();
  const brepFaces =
    mesh.brep_faces && mesh.brep_faces.length > 0 ? mesh.brep_faces : [{ first: 0, last: triCount - 1 }];

  for (let fIdx = 0; fIdx < brepFaces.length; fIdx++) {
    const bf = brepFaces[fIdx]!;
    if (bf.last < bf.first) continue;
    const startIdx = Math.max(0, bf.first * 3);
    const endIdx = Math.min(indices.length, (bf.last + 1) * 3);
    if (endIdx <= startIdx) continue;

    const faceIndices = indices.slice(startIdx, endIdx);
    const meta = faceMetas?.[fIdx];
    const surfaceType = meta?.surfaceType ?? "PLANE";
    surfaceTypes.add(surfaceType);

    let area = 0;
    for (let k = 0; k + 2 < faceIndices.length; k += 3) {
      const a = faceIndices[k]! * 3;
      const b = faceIndices[k + 1]! * 3;
      const c = faceIndices[k + 2]! * 3;
      const ux = vertices[b]! - vertices[a]!;
      const uy = vertices[b + 1]! - vertices[a + 1]!;
      const uz = vertices[b + 2]! - vertices[a + 2]!;
      const vx = vertices[c]! - vertices[a]!;
      const vy = vertices[c + 1]! - vertices[a + 1]!;
      const vz = vertices[c + 2]! - vertices[a + 2]!;
      area += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    }

    faces.push({
      faceId: meta?.faceId ?? `#F${solidIndex + 1}_${fIdx + 1}`,
      faceName: meta?.faceName,
      surfaceId: meta?.surfaceId ?? "#S0",
      surfaceType,
      sameSense: meta?.sameSense ?? true,
      vertices,
      indices: faceIndices,
      normals,
      boundaryLoopPoints: [],
      area,
      color: bf.color ?? mesh.color,
    });
  }

  const bbox = computeMeshBoundingBox(vertices);
  const solid: StepSolidMesh = {
    name,
    solidId,
    vertices,
    positions: vertices,
    indices,
    normals,
    triangleCount: triCount,
    vertexCount: Math.floor(vertices.length / 3),
    faceCount: faces.length,
    faces,
    surfaceTypes: [...surfaceTypes],
    boundingBox: bbox,
    isWatertight: triCount >= 4,
    solids: [],
    color: mesh.color,
  };
  solid.solids = [solid];
  return solid;
}

/**
 * Combines an array of OCCT `OcctMesh` entries into a single `StepSolidMesh` with `solids` preserved.
 */
export function occtMeshesToStepSolidMesh(meshes: OcctMesh[], stepText?: string): StepSolidMesh {
  if (meshes.length === 0) return emptySolidMesh();
  const faceMeta = stepText ? extractStepFaceMetadata(stepText) : undefined;

  const solids: StepSolidMesh[] = [];
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i]!;
    const matchedFaces =
      faceMeta && faceMeta.facesBySolid.length === meshes.length
        ? faceMeta.facesBySolid[i]
        : faceMeta && meshes.length === 1
          ? faceMeta.allFaces
          : undefined;
    const s = occtMeshToStepSolidMesh(m, i, matchedFaces);
    if (s.triangleCount > 0) {
      solids.push(s);
    }
  }

  if (solids.length === 0) return emptySolidMesh();
  if (solids.length === 1) {
    const single = solids[0]!;
    if (faceMeta && faceMeta.allSurfaceTypes.length > 0) {
      single.surfaceTypes = [...new Set([...single.surfaceTypes, ...faceMeta.allSurfaceTypes])];
    }
    return single;
  }

  let totalVerts = 0;
  let totalIndices = 0;
  for (const s of solids) {
    totalVerts += s.vertices.length;
    totalIndices += s.indices.length;
  }

  const combinedVerts = new Float32Array(totalVerts);
  const combinedNorms = new Float32Array(totalVerts);
  const combinedIndices = new Uint32Array(totalIndices);
  const combinedFaces: StepFacePatch[] = [];
  const surfaceTypes = new Set<string>(faceMeta?.allSurfaceTypes ?? []);

  let vOffset = 0;
  let iOffset = 0;
  for (const s of solids) {
    const baseVertex = vOffset / 3;
    combinedVerts.set(s.vertices, vOffset);
    combinedNorms.set(s.normals, vOffset);
    for (let k = 0; k < s.indices.length; k++) {
      combinedIndices[iOffset + k] = s.indices[k]! + baseVertex;
    }
    for (const f of s.faces) {
      const shiftedIndices = new Uint32Array(f.indices.length);
      for (let k = 0; k < f.indices.length; k++) {
        shiftedIndices[k] = f.indices[k]! + baseVertex;
      }
      combinedFaces.push({
        ...f,
        vertices: combinedVerts,
        normals: combinedNorms,
        indices: shiftedIndices,
      });
    }
    for (const st of s.surfaceTypes) surfaceTypes.add(st);
    vOffset += s.vertices.length;
    iOffset += s.indices.length;
  }

  return {
    name: solids.map((s) => s.name).join("+"),
    solidId: solids[0]!.solidId,
    vertices: combinedVerts,
    positions: combinedVerts,
    indices: combinedIndices,
    normals: combinedNorms,
    triangleCount: Math.floor(combinedIndices.length / 3),
    vertexCount: Math.floor(combinedVerts.length / 3),
    faceCount: combinedFaces.length,
    faces: combinedFaces,
    surfaceTypes: [...surfaceTypes],
    boundingBox: computeMeshBoundingBox(combinedVerts),
    isWatertight: solids.every((s) => s.isWatertight),
    solids,
  };
}

/**
 * Tessellates an ISO 10303-21 STEP file via OpenCascade (`occt-import-js` WebAssembly).
 */
export async function tessellateStepWithOcct(
  stepTextOrBuffer: string | Uint8Array,
  options?: StepTessellationOptions & { serverDistBase?: string | null },
): Promise<StepSolidMesh> {
  const text = typeof stepTextOrBuffer === "string" ? stepTextOrBuffer : new TextDecoder().decode(stepTextOrBuffer);
  const buffer = typeof stepTextOrBuffer === "string" ? new TextEncoder().encode(stepTextOrBuffer) : stepTextOrBuffer;
  const segs = Math.max(4, options?.segments ?? 16);
  const occt = await getOcct(options?.serverDistBase ?? null);
  if (!occt) {
    const fallbackMeshes = synthesizeAnalyticStepMeshes(text, segs);
    return fallbackMeshes.length > 0 ? occtMeshesToStepSolidMesh(fallbackMeshes, text) : emptySolidMesh();
  }

  const isMeterUnit = /\bSI_UNIT\s*\(\s*\$\s*,\s*\.METRE\.\s*\)/i.test(text);
  const angularDeflection = Math.min(0.5, Math.max(0.08, (2 * Math.PI) / segs));

  const occtParams = {
    linearUnit: isMeterUnit ? "meter" : "millimeter",
    linearDeflectionType: "bounding_box_ratio",
    linearDeflection: options?.chordalDeflection ?? 0.001,
    angularDeflection,
  };

  const result = occt.ReadStepFile(buffer, occtParams);
  let meshes = result?.meshes ?? [];
  if (meshes.length > 0) {
    assignOcctNodeNames(result?.root, meshes);
    for (const m of meshes) {
      if (m) m.fromOcct = true;
    }
  } else {
    meshes = synthesizeAnalyticStepMeshes(text, segs);
  }
  return occtMeshesToStepSolidMesh(meshes, text);
}
