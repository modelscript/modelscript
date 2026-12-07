// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Extended CAD Interoperability Importers (IGES, 3MF, glTF JSON)
 * & Pluggable Proprietary Translator Registry (.sldprt / .x_t / .ipt -> STEP overlay).
 */

import type { ManifoldSurfaceMesh } from "./manifold-worker.js";
import type { Vec3 } from "./types.js";

function computeMeshNormals(verts: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(verts.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;
    const e1x = verts[ib]! - verts[ia]!,
      e1y = verts[ib + 1]! - verts[ia + 1]!,
      e1z = verts[ib + 2]! - verts[ia + 2]!;
    const e2x = verts[ic]! - verts[ia]!,
      e2y = verts[ic + 1]! - verts[ia + 1]!,
      e2z = verts[ic + 2]! - verts[ia + 2]!;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[ia] = (normals[ia] ?? 0) + nx;
    normals[ia + 1] = (normals[ia + 1] ?? 0) + ny;
    normals[ia + 2] = (normals[ia + 2] ?? 0) + nz;
    normals[ib] = (normals[ib] ?? 0) + nx;
    normals[ib + 1] = (normals[ib + 1] ?? 0) + ny;
    normals[ib + 2] = (normals[ib + 2] ?? 0) + nz;
    normals[ic] = (normals[ic] ?? 0) + nx;
    normals[ic + 1] = (normals[ic + 1] ?? 0) + ny;
    normals[ic + 2] = (normals[ic + 2] ?? 0) + nz;
  }
  for (let i = 0; i + 2 < normals.length; i += 3) {
    const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!) || 1;
    normals[i] = normals[i]! / len;
    normals[i + 1] = normals[i + 1]! / len;
    normals[i + 2] = normals[i + 2]! / len;
  }
  return normals;
}

export interface IgesEntitySummary {
  readonly typeCode: number;
  readonly points: readonly Vec3[];
}

export interface IgesImportResult {
  readonly entities: readonly IgesEntitySummary[];
  readonly mesh: ManifoldSurfaceMesh;
}

/**
 * Parses ASCII IGES (`G`/`D`/`P`) parameter records (`110` Line, `116` Point,
 * `126` Rational B-Spline Curve, `128` NURBS Surface) into polylines and
 * a convex-strip preview {@link ManifoldSurfaceMesh}.
 */
export function importIgesMesh(igesText: string): IgesImportResult {
  const paramLines = igesText
    .split(/\r?\n/)
    .filter((ln) => ln.length >= 73 && ln[72] === "P")
    .map((ln) => ln.slice(0, 64).trim())
    .join(" ");

  const records = paramLines
    .split(";")
    .map((r) => r.trim())
    .filter(Boolean);
  const entities: IgesEntitySummary[] = [];
  const allPts: Vec3[] = [];

  for (const rec of records) {
    const fields = rec.split(",").map((f) => f.trim());
    const typeCode = Number.parseInt(fields[0] ?? "", 10);
    if (!Number.isFinite(typeCode)) continue;

    if (typeCode === 110 && fields.length >= 7) {
      const p0: Vec3 = [Number(fields[1]) || 0, Number(fields[2]) || 0, Number(fields[3]) || 0];
      const p1: Vec3 = [Number(fields[4]) || 0, Number(fields[5]) || 0, Number(fields[6]) || 0];
      entities.push({ typeCode, points: [p0, p1] });
      allPts.push(p0, p1);
    } else if (typeCode === 116 && fields.length >= 4) {
      const p0: Vec3 = [Number(fields[1]) || 0, Number(fields[2]) || 0, Number(fields[3]) || 0];
      entities.push({ typeCode, points: [p0] });
      allPts.push(p0);
    } else if ((typeCode === 126 || typeCode === 128) && fields.length >= 10) {
      const pts: Vec3[] = [];
      for (let i = fields.length - 3; i >= 4; i -= 3) {
        const z = Number(fields[i + 2]);
        const y = Number(fields[i + 1]);
        const x = Number(fields[i]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          pts.unshift([x, y, z]);
        }
        if (pts.length >= 16) break;
      }
      if (pts.length > 0) {
        entities.push({ typeCode, points: pts });
        allPts.push(...pts);
      }
    }
  }

  const tris: number[] = [];
  if (allPts.length >= 3) {
    for (let i = 1; i + 1 < allPts.length; i++) {
      tris.push(0, i, i + 1);
    }
  }
  const vertices = new Float32Array(allPts.flatMap((p) => p));
  const indices = new Uint32Array(tris);

  return {
    entities,
    mesh: {
      vertices,
      indices,
      normals: computeMeshNormals(vertices, indices),
      faceTagIndices: new Uint32Array(indices.length / 3),
      tags: [],
    },
  };
}

/**
 * Parses an ASCII 3MF `3dmodel.model` XML document into a {@link ManifoldSurfaceMesh}.
 */
export function importThreeMfMesh(xmlText: string): ManifoldSurfaceMesh {
  const verts: number[] = [];
  const indices: number[] = [];

  const vRe = /<vertex\b[^>]*\bx=["']([^"']+)["'][^>]*\by=["']([^"']+)["'][^>]*\bz=["']([^"']+)["']/gi;
  let vm: RegExpExecArray | null;
  while ((vm = vRe.exec(xmlText)) !== null) {
    verts.push(Number.parseFloat(vm[1]!) || 0, Number.parseFloat(vm[2]!) || 0, Number.parseFloat(vm[3]!) || 0);
  }

  const tRe = /<triangle\b[^>]*\bv1=["']([^"']+)["'][^>]*\bv2=["']([^"']+)["'][^>]*\bv3=["']([^"']+)["']/gi;
  let tm: RegExpExecArray | null;
  while ((tm = tRe.exec(xmlText)) !== null) {
    indices.push(Number.parseInt(tm[1]!, 10) || 0, Number.parseInt(tm[2]!, 10) || 0, Number.parseInt(tm[3]!, 10) || 0);
  }

  const vertices = new Float32Array(verts);
  const idxArr = new Uint32Array(indices);
  return {
    vertices,
    indices: idxArr,
    normals: computeMeshNormals(vertices, idxArr),
    faceTagIndices: new Uint32Array(idxArr.length / 3),
    tags: [],
  };
}

/**
 * Parses an embedded/inline glTF JSON descriptor containing explicit numeric vertex/index
 * buffers (or base64 data URIs) into a {@link ManifoldSurfaceMesh}.
 */
export function importGltfJsonMesh(gltf: {
  positions: readonly number[];
  indices: readonly number[];
}): ManifoldSurfaceMesh {
  const vertices = new Float32Array(gltf.positions);
  const indices = new Uint32Array(gltf.indices);
  return {
    vertices,
    indices,
    normals: computeMeshNormals(vertices, indices),
    faceTagIndices: new Uint32Array(indices.length / 3),
    tags: [],
  };
}

export type ProprietaryCadFormat = ".sldprt" | ".sldasm" | ".x_t" | ".ipt" | ".catpart";

export type ProprietaryTranslatorFn = (
  fileName: string,
  bytes: Uint8Array,
) => Promise<{ stepText: string; suggestedMsxOverlay: string }>;

/**
 * Registry allowing local/enterprise translation bridges (e.g. ODA/HOOPS/CADExchanger)
 * to normalize proprietary native CAD formats into STEP AP242 + `.cad.msx`.
 */
export class ProprietaryCadTranslatorRegistry {
  private readonly translators = new Map<string, ProprietaryTranslatorFn>();

  register(ext: ProprietaryCadFormat, fn: ProprietaryTranslatorFn): void {
    this.translators.set(ext.toLowerCase(), fn);
  }

  supports(fileName: string): boolean {
    const dot = fileName.lastIndexOf(".");
    if (dot < 0) return false;
    return this.translators.has(fileName.slice(dot).toLowerCase());
  }

  async translate(fileName: string, bytes: Uint8Array): Promise<{ stepText: string; suggestedMsxOverlay: string }> {
    const dot = fileName.lastIndexOf(".");
    const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : "";
    const fn = this.translators.get(ext);
    if (!fn) {
      throw new Error(
        `No proprietary CAD translator registered for '${ext || fileName}'. Register a bridge for .sldprt/.x_t/.ipt/.catpart first.`,
      );
    }
    return fn(fileName, bytes);
  }
}

export const defaultProprietaryCadTranslators: ProprietaryCadTranslatorRegistry =
  new ProprietaryCadTranslatorRegistry();
