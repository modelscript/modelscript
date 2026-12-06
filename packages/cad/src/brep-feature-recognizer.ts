// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — OpenCascade B-Rep Mesh & STEP AP242 PMI Feature Recognizer.
 *
 * Dual-path CAD feature extraction engine combining:
 * - Path A: OpenCascade (`occt-import-js`) WASM tessellation & B-Rep face analysis for
 *   exact 3D AABB, signed tetrahedral volume, surface area, overhang detection,
 *   cylindrical bore/boss clustering, thin-wall opposing-face thickness, and pockets.
 * - Path B: ISO 10303-21 Part 21 STEP B-Rep entity graph parsing (`ADVANCED_FACE`,
 *   `CYLINDRICAL_SURFACE`, `PLANE`, `B_SPLINE_SURFACE`, `CONICAL_SURFACE`,
 *   `TOROIDAL_SURFACE`, `CARTESIAN_POINT`, `PRODUCT`) paired with ASME Y14.5 / AP242 PMI
 *   extraction via {@link extractStepGdtOverlay}.
 */

import { extractStepGdtOverlay, type GdtCallout3D, type GdtOverlayPayload } from "./gdt-overlay.js";

/** Canonical manufacturing feature classifications recognized from B-Rep geometry. */
export type BrepFeatureKind =
  "planar_face" | "bore" | "pocket" | "thin_wall" | "boss" | "overhang" | "sheet_bend" | "solder_pad";

/** Individual geometric + PMI feature recognized on a STEP B-Rep part. */
export interface BrepRecognizedFeature {
  readonly featureId: string;
  readonly kind: BrepFeatureKind;
  readonly nominalMm: number;
  readonly tolerancePlusMm: number;
  readonly toleranceMinusMm: number;
  readonly targetRoughnessRaUm?: number | undefined;
  readonly qifCharacteristicId?: string | undefined;
  readonly sourceEntity?: string | undefined;
  readonly axis?: readonly [number, number, number] | undefined;
  readonly centroid?: readonly [number, number, number] | undefined;
  readonly depthMm?: number | undefined;
  readonly areaMm2?: number | undefined;
  readonly pmiCalloutIds?: readonly string[] | undefined;
  readonly note?: string | undefined;
}

/** Analytical STEP surface entity counts parsed from Part 21 DATA records. */
export interface BrepSurfaceCounts {
  readonly planar: number;
  readonly cylindrical: number;
  readonly conical: number;
  readonly spherical: number;
  readonly toroidal: number;
  readonly bSpline: number;
}

/** Per-part B-Rep recognition summary with geometric metrics and recognized features. */
export interface BrepPartRecognition {
  readonly partId: string;
  readonly partNumber: string;
  readonly name: string;
  readonly boundingBoxMm: [number, number, number];
  readonly volumeMm3: number;
  readonly surfaceAreaMm2: number;
  readonly features: readonly BrepRecognizedFeature[];
  readonly tightestToleranceMm: number;
  readonly targetRoughnessRaUm: number;
  readonly meshCount: number;
  readonly surfaceCounts: BrepSurfaceCounts;
}

/** Configuration options controlling OCCT WASM loading and feature thresholds. */
export interface BrepRecognitionOptions {
  readonly useOcct?: boolean | undefined;
  readonly thinWallThresholdMm?: number | undefined;
  readonly overhangAngleDeg?: number | undefined;
}

/** Complete B-Rep and AP242 PMI feature recognition output for a STEP document. */
export interface BrepRecognitionResult {
  readonly schema: "AP214" | "AP242" | "UNKNOWN";
  readonly occtUsed: boolean;
  readonly parts: readonly BrepPartRecognition[];
  readonly boundingBoxMm: [number, number, number];
  readonly volumeMm3: number;
  readonly surfaceAreaMm2: number;
  readonly gdtOverlay: GdtOverlayPayload;
  readonly warnings: readonly string[];
}

/** CAPP-compatible feature entry matching `@modelscript/manufacturing`'s `ProductFeatureSpec`. */
export interface ManufacturingFeatureSpecLike {
  readonly featureId: string;
  readonly kind: BrepFeatureKind;
  readonly nominalMm: number;
  readonly tolerancePlusMm: number;
  readonly toleranceMinusMm: number;
  readonly targetRoughnessRaUm?: number | undefined;
  readonly qifCharacteristicId?: string | undefined;
}

/** CAPP-compatible part entry matching `@modelscript/manufacturing`'s `ProductPartSpec`. */
export interface ManufacturingPartSpecLike {
  readonly partId: string;
  readonly partNumber: string;
  readonly name: string;
  readonly materialHint: string;
  readonly boundingBoxMm: [number, number, number];
  readonly volumeMm3: number;
  readonly massKg: number;
  readonly annualVolume: number;
  readonly features: readonly ManufacturingFeatureSpecLike[];
  readonly tightestToleranceMm: number;
  readonly targetRoughnessRaUm: number;
}

/** CAPP-compatible join entry matching `@modelscript/manufacturing`'s `AssemblyJoinConstraint`. */
export interface ManufacturingJoinConstraintLike {
  readonly joinId: string;
  readonly parentPartId: string;
  readonly childPartId: string;
  readonly joinKind: "fastener" | "weld" | "press_fit" | "adhesive" | "solder";
}

/** CAPP-compatible assembly specification matching `@modelscript/manufacturing`'s `ProductAssemblySpec`. */
export interface ManufacturingAssemblySpecLike {
  readonly assemblyId: string;
  readonly name: string;
  readonly targetUnitsPerYear: number;
  readonly shiftsPerDay: number;
  readonly operatingDaysPerYear: number;
  readonly parts: readonly ManufacturingPartSpecLike[];
  readonly joins: readonly ManufacturingJoinConstraintLike[];
}

// ── Internal OCCT types & lazy singleton loader ─────────────────────────

interface OcctBrepFace {
  readonly first: number;
  readonly last: number;
  readonly color?: readonly number[] | null | undefined;
}

interface OcctMesh {
  readonly name?: string | undefined;
  readonly color?: readonly number[] | undefined;
  readonly brep_faces?: readonly OcctBrepFace[] | undefined;
  readonly attributes: {
    readonly position: { readonly array: ArrayLike<number> };
    readonly normal?: { readonly array: ArrayLike<number> } | undefined;
  };
  readonly index: { readonly array: ArrayLike<number> };
}

interface OcctHierarchyNode {
  readonly name?: string | undefined;
  readonly meshes?: readonly number[] | undefined;
  readonly children?: readonly OcctHierarchyNode[] | undefined;
}

interface OcctReadResult {
  readonly success?: boolean | undefined;
  readonly root?: OcctHierarchyNode | undefined;
  readonly meshes?: readonly OcctMesh[] | undefined;
}

interface OcctImporter {
  ReadStepFile(content: Uint8Array, params: Record<string, unknown> | null): OcctReadResult;
}

type OcctInitFn = (opts?: { locateFile?: (p: string) => string }) => Promise<OcctImporter>;

let cachedOcctPromise: Promise<OcctImporter | null> | null = null;

async function getOcctImporter(): Promise<OcctImporter | null> {
  if (!cachedOcctPromise) {
    cachedOcctPromise = (async (): Promise<OcctImporter | null> => {
      try {
        const { createRequire } = await import("node:module");
        const req = createRequire(import.meta.url);
        const occtPkg: string = "occt-import-js";
        const mod = (await import(occtPkg)) as { default?: OcctInitFn };
        const initOcct = mod.default ?? (mod as unknown as OcctInitFn);
        if (typeof initOcct !== "function") return null;
        return await initOcct({
          locateFile: (p: string): string => (p.endsWith(".wasm") ? req.resolve(`occt-import-js/dist/${p}`) : p),
        });
      } catch {
        return null;
      }
    })();
  }
  return cachedOcctPromise;
}

// ── Vector & geometry helpers ────────────────────────────────────────────

type Vec3Tuple = [number, number, number];

function dot3(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function sub3(a: readonly [number, number, number], b: readonly [number, number, number]): Vec3Tuple {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross3(a: readonly [number, number, number], b: readonly [number, number, number]): Vec3Tuple {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function norm3(v: readonly [number, number, number]): Vec3Tuple {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function dist3(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function roundNum(v: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(v * factor) / factor;
}

function slugifyId(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function orthoBasisFromAxis(axis: readonly [number, number, number]): { u: Vec3Tuple; v: Vec3Tuple } {
  const ref: Vec3Tuple = Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = norm3(cross3(ref, axis));
  const v = norm3(cross3(axis, u));
  return { u, v };
}

/**
 * Computes the unit eigenvector corresponding to the smallest eigenvalue of a 3x3
 * symmetric positive semi-definite matrix via Jacobi rotations.
 */
function smallestEigenvector3x3(m: readonly [number, number, number, number, number, number]): Vec3Tuple {
  // Symmetric entries: [m00, m01, m02, m11, m12, m22]
  const a: [number[], number[], number[]] = [
    [m[0], m[1], m[2]],
    [m[1], m[3], m[4]],
    [m[2], m[4], m[5]],
  ];
  const v: [number[], number[], number[]] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  for (let iter = 0; iter < 24; iter++) {
    let p = 0;
    let q = 1;
    let maxVal = Math.abs(a[0][1]!);
    if (Math.abs(a[0][2]!) > maxVal) {
      maxVal = Math.abs(a[0][2]!);
      p = 0;
      q = 2;
    }
    if (Math.abs(a[1][2]!) > maxVal) {
      maxVal = Math.abs(a[1][2]!);
      p = 1;
      q = 2;
    }
    if (maxVal < 1e-12) break;

    const app = a[p]![p]!;
    const aqq = a[q]![q]!;
    const apq = a[p]![q]!;
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    a[p]![p] = app - t * apq;
    a[q]![q] = aqq + t * apq;
    a[p]![q] = 0;
    a[q]![p] = 0;

    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = a[r]![p]!;
        const arq = a[r]![q]!;
        a[r]![p] = c * arp - s * arq;
        a[p]![r] = a[r]![p]!;
        a[r]![q] = s * arp + c * arq;
        a[q]![r] = a[r]![q]!;
      }
      const vrp = v[r]![p]!;
      const vrq = v[r]![q]!;
      v[r]![p] = c * vrp - s * vrq;
      v[r]![q] = s * vrp + c * vrq;
    }
  }

  let minIdx = 0;
  if (a[1][1]! < a[minIdx]![minIdx]!) minIdx = 1;
  if (a[2][2]! < a[minIdx]![minIdx]!) minIdx = 2;
  return norm3([v[0][minIdx]!, v[1][minIdx]!, v[2][minIdx]!]);
}

/**
 * Fits a 2D circle `(cu, cv, radius)` to points `(u, v)` using Kåsa algebraic least squares.
 * Returns `null` if the points are collinear or degenerate.
 */
function fitCircle2D(pts: readonly [number, number][]): {
  cu: number;
  cv: number;
  radius: number;
  rmsError: number;
  angularSpanRad: number;
} | null {
  if (pts.length < 3) return null;
  let sumU = 0;
  let sumV = 0;
  for (const [u, v] of pts) {
    sumU += u;
    sumV += v;
  }
  const meanU = sumU / pts.length;
  const meanV = sumV / pts.length;

  let suu = 0;
  let suv = 0;
  let svv = 0;
  let suuu = 0;
  let svvv = 0;
  let suvv = 0;
  let svuu = 0;
  for (const [pu, pv] of pts) {
    const u = pu - meanU;
    const v = pv - meanV;
    const uu = u * u;
    const vv = v * v;
    suu += uu;
    svv += vv;
    suv += u * v;
    suuu += uu * u;
    svvv += vv * v;
    suvv += u * vv;
    svuu += v * uu;
  }

  const det = suu * svv - suv * suv;
  if (Math.abs(det) <= 1e-9) return null;

  const rhs1 = 0.5 * (suuu + suvv);
  const rhs2 = 0.5 * (svvv + svuu);
  const uc = (rhs1 * svv - rhs2 * suv) / det;
  const vc = (suu * rhs2 - suv * rhs1) / det;
  const cu = meanU + uc;
  const cv = meanV + vc;

  let rSum = 0;
  for (const [pu, pv] of pts) {
    rSum += Math.hypot(pu - cu, pv - cv);
  }
  const radius = rSum / pts.length;
  if (!Number.isFinite(radius) || radius <= 1e-4) return null;

  let errSq = 0;
  const angles: number[] = [];
  for (const [pu, pv] of pts) {
    const d = Math.hypot(pu - cu, pv - cv);
    errSq += (d - radius) * (d - radius);
    angles.push(Math.atan2(pv - cv, pu - cu));
  }
  const rmsError = Math.sqrt(errSq / pts.length);

  angles.sort((x, y) => x - y);
  let maxGap = 0;
  for (let i = 1; i < angles.length; i++) {
    maxGap = Math.max(maxGap, angles[i]! - angles[i - 1]!);
  }
  if (angles.length >= 2) {
    maxGap = Math.max(maxGap, 2 * Math.PI - (angles[angles.length - 1]! - angles[0]!));
  }
  const angularSpanRad = Math.max(0, 2 * Math.PI - maxGap);

  return { cu, cv, radius, rmsError, angularSpanRad };
}

// ── Path A: OCCT Mesh & B-Rep Face Analyzer ──────────────────────────────

interface AnalyzedTriangle {
  readonly p0: Vec3Tuple;
  readonly p1: Vec3Tuple;
  readonly p2: Vec3Tuple;
  readonly centroid: Vec3Tuple;
  readonly normal: Vec3Tuple;
  readonly area: number;
}

interface OcctCylinderCandidate {
  readonly kind: "bore" | "boss";
  readonly axis: Vec3Tuple;
  readonly center: Vec3Tuple;
  readonly radius: number;
  readonly depthMm: number;
  readonly areaMm2: number;
}

interface OcctPlanarCluster {
  readonly normal: Vec3Tuple;
  readonly offset: number;
  readonly centroid: Vec3Tuple;
  readonly areaMm2: number;
  readonly minPt: Vec3Tuple;
  readonly maxPt: Vec3Tuple;
}

interface OcctPartGeometry {
  readonly name: string;
  readonly meshCount: number;
  readonly boundingBoxMm: [number, number, number];
  readonly minPt: Vec3Tuple;
  readonly maxPt: Vec3Tuple;
  readonly volumeMm3: number;
  readonly surfaceAreaMm2: number;
  readonly features: MutableRecognizedFeature[];
}

interface MutableRecognizedFeature {
  featureId: string;
  kind: BrepFeatureKind;
  nominalMm: number;
  tolerancePlusMm: number;
  toleranceMinusMm: number;
  targetRoughnessRaUm?: number | undefined;
  qifCharacteristicId?: string | undefined;
  sourceEntity?: string | undefined;
  axis?: Vec3Tuple | undefined;
  centroid?: Vec3Tuple | undefined;
  depthMm?: number | undefined;
  areaMm2?: number | undefined;
  pmiCalloutIds?: string[] | undefined;
  note?: string | undefined;
  pmiMatched?: boolean | undefined;
}

function defaultToleranceForKind(kind: BrepFeatureKind): { tol: number; ra: number } {
  switch (kind) {
    case "bore":
      return { tol: 0.025, ra: 0.8 };
    case "overhang":
      return { tol: 0.1, ra: 6.3 };
    case "sheet_bend":
      return { tol: 0.1, ra: 3.2 };
    case "boss":
    case "thin_wall":
    case "pocket":
    case "planar_face":
    case "solder_pad":
      return { tol: 0.05, ra: 1.6 };
  }
}

function collectOcctMeshGroups(
  res: OcctReadResult,
  fallbackPartNames: readonly string[],
): Array<{ name: string; meshes: readonly OcctMesh[] }> {
  const allMeshes = res.meshes ?? [];
  if (allMeshes.length === 0) return [];

  const groups: Array<{ name: string; meshIndices: number[] }> = [];
  const visitNode = (node: OcctHierarchyNode, inheritedName: string): void => {
    const nodeName = node.name && node.name.trim().length > 0 ? node.name.trim() : inheritedName;
    const ownMeshes = node.meshes ?? [];
    if (ownMeshes.length > 0) {
      groups.push({ name: nodeName || `Part_${groups.length + 1}`, meshIndices: [...ownMeshes] });
    }
    for (const child of node.children ?? []) {
      visitNode(child, nodeName);
    }
  };

  if (res.root) {
    visitNode(res.root, "");
  }

  if (groups.length === 0) {
    return [
      {
        name: fallbackPartNames[0] ?? allMeshes[0]?.name ?? "Part_1",
        meshes: allMeshes,
      },
    ];
  }

  // If OCCT grouped everything under a single empty-named leaf, prefer STEP PRODUCT name
  if (groups.length === 1 && fallbackPartNames.length >= 1) {
    const g = groups[0]!;
    if (!g.name || g.name === "Part_1") {
      g.name = fallbackPartNames[0]!;
    }
  }

  return groups
    .map((g, idx) => ({
      name: g.name || fallbackPartNames[idx] || `Part_${idx + 1}`,
      meshes: g.meshIndices.map((mIdx) => allMeshes[mIdx]).filter((m): m is OcctMesh => m !== undefined),
    }))
    .filter((g) => g.meshes.length > 0);
}

function analyzeOcctMeshGroup(
  groupName: string,
  meshes: readonly OcctMesh[],
  partIdPrefix: string,
  thinWallThresholdMm: number,
  overhangAngleDeg: number,
): OcctPartGeometry {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  let totalVolume = 0;
  let totalArea = 0;

  const faceGroups: AnalyzedTriangle[][] = [];

  for (const mesh of meshes) {
    const pos = mesh.attributes.position.array;
    const idx = mesh.index.array;
    const triCount = Math.floor(idx.length / 3);
    if (triCount === 0) continue;

    // First pass over mesh to compute bounding box and signed volume orientation
    let meshSignedVol6 = 0;
    const meshTris: AnalyzedTriangle[] = [];

    for (let t = 0; t < triCount; t++) {
      const i0 = (idx[t * 3] ?? 0) * 3;
      const i1 = (idx[t * 3 + 1] ?? 0) * 3;
      const i2 = (idx[t * 3 + 2] ?? 0) * 3;
      if (i0 + 2 >= pos.length || i1 + 2 >= pos.length || i2 + 2 >= pos.length) continue;

      const p0: Vec3Tuple = [pos[i0]!, pos[i0 + 1]!, pos[i0 + 2]!];
      const p1: Vec3Tuple = [pos[i1]!, pos[i1 + 1]!, pos[i1 + 2]!];
      const p2: Vec3Tuple = [pos[i2]!, pos[i2 + 1]!, pos[i2 + 2]!];

      for (const p of [p0, p1, p2]) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[2] < minZ) minZ = p[2];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
        if (p[2] > maxZ) maxZ = p[2];
      }

      const e1 = sub3(p1, p0);
      const e2 = sub3(p2, p0);
      const c = cross3(e1, e2);
      const cLen = Math.hypot(c[0], c[1], c[2]);
      const area = 0.5 * cLen;
      const normal: Vec3Tuple = cLen > 1e-12 ? [c[0] / cLen, c[1] / cLen, c[2] / cLen] : [0, 0, 1];
      const centroid: Vec3Tuple = [
        (p0[0] + p1[0] + p2[0]) / 3,
        (p0[1] + p1[1] + p2[1]) / 3,
        (p0[2] + p1[2] + p2[2]) / 3,
      ];

      meshSignedVol6 += dot3(p0, cross3(p1, p2));
      totalArea += area;
      meshTris.push({ p0, p1, p2, centroid, normal, area });
    }

    const volSign = meshSignedVol6 < 0 ? -1 : 1;
    if (volSign < 0) {
      for (let t = 0; t < meshTris.length; t++) {
        const tri = meshTris[t]!;
        meshTris[t] = {
          ...tri,
          normal: [-tri.normal[0], -tri.normal[1], -tri.normal[2]],
        };
      }
    }
    totalVolume += Math.abs(meshSignedVol6) / 6;

    const brepFaces = mesh.brep_faces;
    if (brepFaces && brepFaces.length > 0) {
      const covered = new Uint8Array(meshTris.length);
      for (const bf of brepFaces) {
        const start = Math.max(0, bf.first);
        const end = Math.min(meshTris.length - 1, bf.last);
        const group: AnalyzedTriangle[] = [];
        for (let t = start; t <= end; t++) {
          const tri = meshTris[t];
          if (tri) {
            group.push(tri);
            covered[t] = 1;
          }
        }
        if (group.length > 0) faceGroups.push(group);
      }
      const leftover: AnalyzedTriangle[] = [];
      for (let t = 0; t < meshTris.length; t++) {
        if (!covered[t]) {
          leftover.push(meshTris[t]!);
        }
      }
      if (leftover.length > 0) faceGroups.push(leftover);
    } else if (meshTris.length > 0) {
      faceGroups.push(meshTris);
    }
  }

  const dx = Number.isFinite(minX) ? Math.max(0, maxX - minX) : 0;
  const dy = Number.isFinite(minY) ? Math.max(0, maxY - minY) : 0;
  const dz = Number.isFinite(minZ) ? Math.max(0, maxZ - minZ) : 0;
  const boundingBoxMm: [number, number, number] = [roundNum(dx, 4), roundNum(dy, 4), roundNum(dz, 4)];
  const minPt: Vec3Tuple = Number.isFinite(minX) ? [minX, minY, minZ] : [0, 0, 0];
  const maxPt: Vec3Tuple = Number.isFinite(maxX) ? [maxX, maxY, maxZ] : [0, 0, 0];

  const features: MutableRecognizedFeature[] = [];
  let featIdx = 1;

  // 1. Overhang detection across all triangles (excluding bottom base plane z <= minZ + 0.5)
  const cosThresh = Math.cos((overhangAngleDeg * Math.PI) / 180);
  let overhangArea = 0;
  let ohCx = 0;
  let ohCy = 0;
  let ohCz = 0;
  let maxOverhangSlopeDeg = 0;

  for (const fg of faceGroups) {
    for (const tri of fg) {
      if (tri.area <= 1e-9) continue;
      if (tri.centroid[2] <= minPt[2] + 0.5) continue;
      if (tri.normal[2] < -cosThresh) {
        overhangArea += tri.area;
        ohCx += tri.centroid[0] * tri.area;
        ohCy += tri.centroid[1] * tri.area;
        ohCz += tri.centroid[2] * tri.area;
        const slopeDeg = (Math.asin(Math.min(1, Math.abs(tri.normal[2]))) * 180) / Math.PI;
        if (slopeDeg > maxOverhangSlopeDeg) maxOverhangSlopeDeg = slopeDeg;
      }
    }
  }

  if (overhangArea > 0.1 && overhangArea / Math.max(totalArea, 1e-6) > 0.002) {
    const ohDefaults = defaultToleranceForKind("overhang");
    features.push({
      featureId: `${partIdPrefix}-overhang-${featIdx++}`,
      kind: "overhang",
      nominalMm: roundNum(maxOverhangSlopeDeg, 2),
      tolerancePlusMm: ohDefaults.tol,
      toleranceMinusMm: ohDefaults.tol,
      targetRoughnessRaUm: ohDefaults.ra,
      sourceEntity: "OCCT_MESH",
      centroid: [roundNum(ohCx / overhangArea, 3), roundNum(ohCy / overhangArea, 3), roundNum(ohCz / overhangArea, 3)],
      areaMm2: roundNum(overhangArea, 3),
      note: `Downward-facing overhang area ${roundNum(overhangArea, 2)} mm^2 (${roundNum((overhangArea / Math.max(totalArea, 1)) * 100, 1)}%, max ${roundNum(maxOverhangSlopeDeg, 1)} deg)`,
    });
  }

  // 2. Analyze B-Rep faces into planar clusters & cylindrical bore/boss candidates
  const cylinderCandidates: OcctCylinderCandidate[] = [];
  const rawPlanarFaces: OcctPlanarCluster[] = [];

  for (const fg of faceGroups) {
    let fArea = 0;
    let avgNx = 0;
    let avgNy = 0;
    let avgNz = 0;
    let fCx = 0;
    let fCy = 0;
    let fCz = 0;
    let fMinX = Infinity;
    let fMinY = Infinity;
    let fMinZ = Infinity;
    let fMaxX = -Infinity;
    let fMaxY = -Infinity;
    let fMaxZ = -Infinity;

    for (const tri of fg) {
      fArea += tri.area;
      avgNx += tri.normal[0] * tri.area;
      avgNy += tri.normal[1] * tri.area;
      avgNz += tri.normal[2] * tri.area;
      fCx += tri.centroid[0] * tri.area;
      fCy += tri.centroid[1] * tri.area;
      fCz += tri.centroid[2] * tri.area;
      for (const p of [tri.p0, tri.p1, tri.p2]) {
        if (p[0] < fMinX) fMinX = p[0];
        if (p[1] < fMinY) fMinY = p[1];
        if (p[2] < fMinZ) fMinZ = p[2];
        if (p[0] > fMaxX) fMaxX = p[0];
        if (p[1] > fMaxY) fMaxY = p[1];
        if (p[2] > fMaxZ) fMaxZ = p[2];
      }
    }
    if (fArea <= 1e-6) continue;

    const centroid: Vec3Tuple = [fCx / fArea, fCy / fArea, fCz / fArea];
    const avgLen = Math.hypot(avgNx, avgNy, avgNz);
    const unitAvgN: Vec3Tuple = avgLen > 1e-9 ? [avgNx / avgLen, avgNy / avgLen, avgNz / avgLen] : [0, 0, 1];

    // Check planarity
    let isPlanar = avgLen > 0.9 * fArea;
    if (isPlanar) {
      for (const tri of fg) {
        if (tri.area > 1e-6 && dot3(tri.normal, unitAvgN) < 0.985) {
          isPlanar = false;
          break;
        }
      }
    }

    if (isPlanar) {
      rawPlanarFaces.push({
        normal: unitAvgN,
        offset: dot3(centroid, unitAvgN),
        centroid,
        areaMm2: fArea,
        minPt: [fMinX, fMinY, fMinZ],
        maxPt: [fMaxX, fMaxY, fMaxZ],
      });
      continue;
    }

    // Check cylindrical / vertical curved face
    let m00 = 0;
    let m01 = 0;
    let m02 = 0;
    let m11 = 0;
    let m12 = 0;
    let m22 = 0;
    for (const tri of fg) {
      const w = tri.area;
      m00 += w * tri.normal[0] * tri.normal[0];
      m01 += w * tri.normal[0] * tri.normal[1];
      m02 += w * tri.normal[0] * tri.normal[2];
      m11 += w * tri.normal[1] * tri.normal[1];
      m12 += w * tri.normal[1] * tri.normal[2];
      m22 += w * tri.normal[2] * tri.normal[2];
    }

    let axis = smallestEigenvector3x3([m00, m01, m02, m11, m12, m22]);
    // Snap near-canonical axes
    for (const canon of [[0, 0, 1] as Vec3Tuple, [0, 1, 0] as Vec3Tuple, [1, 0, 0] as Vec3Tuple]) {
      if (Math.abs(dot3(axis, canon)) > 0.995) {
        axis = dot3(axis, canon) >= 0 ? canon : [-canon[0], -canon[1], -canon[2]];
        break;
      }
    }
    // Canonicalize axis sign
    if (
      axis[2] < -1e-6 ||
      (Math.abs(axis[2]) <= 1e-6 && axis[1] < -1e-6) ||
      (Math.abs(axis[2]) <= 1e-6 && Math.abs(axis[1]) <= 1e-6 && axis[0] < 0)
    ) {
      axis = [-axis[0], -axis[1], -axis[2]];
    }

    let maxAxialNormal = 0;
    for (const tri of fg) {
      if (tri.area > 1e-7) {
        maxAxialNormal = Math.max(maxAxialNormal, Math.abs(dot3(tri.normal, axis)));
      }
    }
    if (maxAxialNormal >= 0.25) continue;

    const { u, v } = orthoBasisFromAxis(axis);
    const uniqueVerts = new Map<string, Vec3Tuple>();
    let minAx = Infinity;
    let maxAx = -Infinity;
    for (const tri of fg) {
      for (const p of [tri.p0, tri.p1, tri.p2]) {
        const ax = dot3(p, axis);
        if (ax < minAx) minAx = ax;
        if (ax > maxAx) maxAx = ax;
        const key = `${roundNum(p[0], 3)},${roundNum(p[1], 3)},${roundNum(p[2], 3)}`;
        if (!uniqueVerts.has(key)) uniqueVerts.set(key, p);
      }
    }

    const pts2d: [number, number][] = [];
    for (const p of uniqueVerts.values()) {
      pts2d.push([dot3(p, u), dot3(p, v)]);
    }
    const fitted = fitCircle2D(pts2d);
    if (!fitted) continue;
    if (fitted.rmsError > Math.max(0.05, 0.06 * fitted.radius)) continue;
    if (fitted.angularSpanRad < (35 * Math.PI) / 180) continue;

    const midAx = 0.5 * (minAx + maxAx);
    const center3d: Vec3Tuple = [
      fitted.cu * u[0] + fitted.cv * v[0] + midAx * axis[0],
      fitted.cu * u[1] + fitted.cv * v[1] + midAx * axis[1],
      fitted.cu * u[2] + fitted.cv * v[2] + midAx * axis[2],
    ];

    let radialDotSum = 0;
    for (const tri of fg) {
      const rel = sub3(tri.centroid, center3d);
      const axComp = dot3(rel, axis);
      const radial: Vec3Tuple = [rel[0] - axComp * axis[0], rel[1] - axComp * axis[1], rel[2] - axComp * axis[2]];
      radialDotSum += tri.area * dot3(tri.normal, radial);
    }

    const cylKind: "bore" | "boss" = radialDotSum < 0 ? "bore" : "boss";
    const depthMm = Math.max(0, maxAx - minAx);
    cylinderCandidates.push({
      kind: cylKind,
      axis,
      center: center3d,
      radius: fitted.radius,
      depthMm,
      areaMm2: fArea,
    });
  }

  // Merge coaxial cylindrical faces (e.g., two 180-deg half-cylinder faces sharing one bore)
  const mergedCyls: OcctCylinderCandidate[] = [];
  for (const cand of cylinderCandidates) {
    const existingIdx = mergedCyls.findIndex((m) => {
      if (m.kind !== cand.kind) return false;
      if (Math.abs(dot3(m.axis, cand.axis)) < 0.99) return false;
      if (Math.abs(m.radius - cand.radius) > Math.max(0.1, 0.05 * cand.radius)) return false;
      const delta = sub3(cand.center, m.center);
      const along = dot3(delta, m.axis);
      const perp = Math.hypot(delta[0] - along * m.axis[0], delta[1] - along * m.axis[1], delta[2] - along * m.axis[2]);
      return perp < Math.max(0.2, 0.05 * cand.radius) && Math.abs(along) <= 0.5 * (m.depthMm + cand.depthMm) + 0.5;
    });

    if (existingIdx >= 0) {
      const ex = mergedCyls[existingIdx]!;
      const totalCylArea = ex.areaMm2 + cand.areaMm2;
      const wEx = ex.areaMm2 / totalCylArea;
      const wCand = cand.areaMm2 / totalCylArea;
      mergedCyls[existingIdx] = {
        kind: ex.kind,
        axis: ex.axis,
        center: [
          ex.center[0] * wEx + cand.center[0] * wCand,
          ex.center[1] * wEx + cand.center[1] * wCand,
          ex.center[2] * wEx + cand.center[2] * wCand,
        ],
        radius: ex.radius * wEx + cand.radius * wCand,
        depthMm: Math.max(ex.depthMm, cand.depthMm),
        areaMm2: totalCylArea,
      };
    } else {
      mergedCyls.push(cand);
    }
  }

  for (const cyl of mergedCyls) {
    const defs = defaultToleranceForKind(cyl.kind);
    features.push({
      featureId: `${partIdPrefix}-${cyl.kind}-${featIdx++}`,
      kind: cyl.kind,
      nominalMm: roundNum(cyl.radius * 2, 4),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "OCCT_MESH",
      axis: [roundNum(cyl.axis[0], 4), roundNum(cyl.axis[1], 4), roundNum(cyl.axis[2], 4)],
      centroid: [roundNum(cyl.center[0], 3), roundNum(cyl.center[1], 3), roundNum(cyl.center[2], 3)],
      depthMm: roundNum(cyl.depthMm, 3),
      areaMm2: roundNum(cyl.areaMm2, 3),
    });
  }

  // 3. Merge coplanar planar faces
  const mergedPlanar: OcctPlanarCluster[] = [];
  for (const pf of rawPlanarFaces) {
    const idx = mergedPlanar.findIndex(
      (m) => dot3(m.normal, pf.normal) > 0.995 && Math.abs(m.offset - pf.offset) < 0.05,
    );
    if (idx >= 0) {
      const ex = mergedPlanar[idx]!;
      const sumArea = ex.areaMm2 + pf.areaMm2;
      mergedPlanar[idx] = {
        normal: ex.normal,
        offset: ex.offset,
        centroid: [
          (ex.centroid[0] * ex.areaMm2 + pf.centroid[0] * pf.areaMm2) / sumArea,
          (ex.centroid[1] * ex.areaMm2 + pf.centroid[1] * pf.areaMm2) / sumArea,
          (ex.centroid[2] * ex.areaMm2 + pf.centroid[2] * pf.areaMm2) / sumArea,
        ],
        areaMm2: sumArea,
        minPt: [
          Math.min(ex.minPt[0], pf.minPt[0]),
          Math.min(ex.minPt[1], pf.minPt[1]),
          Math.min(ex.minPt[2], pf.minPt[2]),
        ],
        maxPt: [
          Math.max(ex.maxPt[0], pf.maxPt[0]),
          Math.max(ex.maxPt[1], pf.maxPt[1]),
          Math.max(ex.maxPt[2], pf.maxPt[2]),
        ],
      };
    } else {
      mergedPlanar.push(pf);
    }
  }

  // 4. Thin-wall detection (opposing parallel planar faces & minimum AABB dimension)
  const thinWallOffsets: number[] = [];
  const minAabbDim = Math.min(dx, dy, dz);
  if (minAabbDim > 0.05 && minAabbDim < thinWallThresholdMm) {
    const defs = defaultToleranceForKind("thin_wall");
    thinWallOffsets.push(minAabbDim);
    features.push({
      featureId: `${partIdPrefix}-thin-wall-${featIdx++}`,
      kind: "thin_wall",
      nominalMm: roundNum(minAabbDim, 3),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "OCCT_MESH",
      centroid: [
        roundNum(0.5 * (minPt[0] + maxPt[0]), 3),
        roundNum(0.5 * (minPt[1] + maxPt[1]), 3),
        roundNum(0.5 * (minPt[2] + maxPt[2]), 3),
      ],
      note: `Minimum overall wall/sheet thickness ${roundNum(minAabbDim, 3)} mm (< ${thinWallThresholdMm} mm)`,
    });
  }

  for (let i = 0; i < mergedPlanar.length; i++) {
    const f1 = mergedPlanar[i]!;
    for (let j = i + 1; j < mergedPlanar.length; j++) {
      const f2 = mergedPlanar[j]!;
      if (dot3(f1.normal, f2.normal) > -0.98) continue;
      // Solid thickness requires (p1 - p2) . n1 > 0
      const thickness = dot3(sub3(f1.centroid, f2.centroid), f1.normal);
      if (thickness <= 0.05 || thickness >= thinWallThresholdMm) continue;

      const { u, v } = orthoBasisFromAxis(f1.normal);
      const projBounds = (cl: OcctPlanarCluster): { uMin: number; uMax: number; vMin: number; vMax: number } => {
        const corners: Vec3Tuple[] = [
          [cl.minPt[0], cl.minPt[1], cl.minPt[2]],
          [cl.maxPt[0], cl.maxPt[1], cl.maxPt[2]],
        ];
        let uMin = Infinity;
        let uMax = -Infinity;
        let vMin = Infinity;
        let vMax = -Infinity;
        for (const cx of [corners[0]![0], corners[1]![0]]) {
          for (const cy of [corners[0]![1], corners[1]![1]]) {
            for (const cz of [corners[0]![2], corners[1]![2]]) {
              const p: Vec3Tuple = [cx, cy, cz];
              const pu = dot3(p, u);
              const pv = dot3(p, v);
              if (pu < uMin) uMin = pu;
              if (pu > uMax) uMax = pu;
              if (pv < vMin) vMin = pv;
              if (pv > vMax) vMax = pv;
            }
          }
        }
        return { uMin, uMax, vMin, vMax };
      };

      const b1 = projBounds(f1);
      const b2 = projBounds(f2);
      const uOverlap = Math.min(b1.uMax, b2.uMax) - Math.max(b1.uMin, b2.uMin);
      const vOverlap = Math.min(b1.vMax, b2.vMax) - Math.max(b1.vMin, b2.vMin);
      if (uOverlap <= 0.25 || vOverlap <= 0.25) continue;

      if (thinWallOffsets.some((t) => Math.abs(t - thickness) < 0.05)) continue;
      thinWallOffsets.push(thickness);
      const defs = defaultToleranceForKind("thin_wall");
      features.push({
        featureId: `${partIdPrefix}-thin-wall-${featIdx++}`,
        kind: "thin_wall",
        nominalMm: roundNum(thickness, 3),
        tolerancePlusMm: defs.tol,
        toleranceMinusMm: defs.tol,
        targetRoughnessRaUm: defs.ra,
        sourceEntity: "OCCT_MESH",
        axis: [roundNum(f1.normal[0], 4), roundNum(f1.normal[1], 4), roundNum(f1.normal[2], 4)],
        centroid: [
          roundNum(0.5 * (f1.centroid[0] + f2.centroid[0]), 3),
          roundNum(0.5 * (f1.centroid[1] + f2.centroid[1]), 3),
          roundNum(0.5 * (f1.centroid[2] + f2.centroid[2]), 3),
        ],
        note: `Opposing parallel face wall thickness ${roundNum(thickness, 3)} mm`,
      });
    }
  }

  // 5. Interior pocket & primary planar face detection
  const sortedPlanar = [...mergedPlanar].sort((a, b) => b.areaMm2 - a.areaMm2);
  let emittedPlanarCount = 0;
  for (const pf of sortedPlanar) {
    const isInteriorHorizontal =
      pf.normal[2] > 0.95 && pf.centroid[2] > minPt[2] + 0.5 && pf.centroid[2] < maxPt[2] - 0.5;
    if (isInteriorHorizontal) {
      const span = Math.max(pf.maxPt[0] - pf.minPt[0], pf.maxPt[1] - pf.minPt[1]);
      // Skip blind-bore circular floor if already covered by a bore centered at the same XY
      const coveredByBore = mergedCyls.some(
        (c) =>
          c.kind === "bore" &&
          Math.abs(c.axis[2]) > 0.95 &&
          Math.hypot(c.center[0] - pf.centroid[0], c.center[1] - pf.centroid[1]) < 0.5 &&
          Math.abs(c.radius * 2 - span) < 0.6,
      );
      if (!coveredByBore && span > 0.5) {
        const defs = defaultToleranceForKind("pocket");
        features.push({
          featureId: `${partIdPrefix}-pocket-${featIdx++}`,
          kind: "pocket",
          nominalMm: roundNum(span, 3),
          tolerancePlusMm: defs.tol,
          toleranceMinusMm: defs.tol,
          targetRoughnessRaUm: defs.ra,
          sourceEntity: "OCCT_MESH",
          axis: [roundNum(pf.normal[0], 4), roundNum(pf.normal[1], 4), roundNum(pf.normal[2], 4)],
          centroid: [roundNum(pf.centroid[0], 3), roundNum(pf.centroid[1], 3), roundNum(pf.centroid[2], 3)],
          depthMm: roundNum(maxPt[2] - pf.centroid[2], 3),
          areaMm2: roundNum(pf.areaMm2, 3),
        });
        continue;
      }
    }

    if (emittedPlanarCount < 4 && pf.areaMm2 >= Math.max(1.0, 0.04 * totalArea)) {
      const span = Math.max(pf.maxPt[0] - pf.minPt[0], pf.maxPt[1] - pf.minPt[1], pf.maxPt[2] - pf.minPt[2]);
      const defs = defaultToleranceForKind("planar_face");
      features.push({
        featureId: `${partIdPrefix}-plane-${featIdx++}`,
        kind: "planar_face",
        nominalMm: roundNum(Math.max(1, span), 3),
        tolerancePlusMm: defs.tol,
        toleranceMinusMm: defs.tol,
        targetRoughnessRaUm: defs.ra,
        sourceEntity: "OCCT_MESH",
        axis: [roundNum(pf.normal[0], 4), roundNum(pf.normal[1], 4), roundNum(pf.normal[2], 4)],
        centroid: [roundNum(pf.centroid[0], 3), roundNum(pf.centroid[1], 3), roundNum(pf.centroid[2], 3)],
        areaMm2: roundNum(pf.areaMm2, 3),
      });
      emittedPlanarCount++;
    }
  }

  return {
    name: groupName,
    meshCount: meshes.length,
    boundingBoxMm,
    minPt,
    maxPt,
    volumeMm3: roundNum(totalVolume, 3),
    surfaceAreaMm2: roundNum(totalArea, 3),
    features,
  };
}

// ── Path B: ISO 10303-21 STEP B-Rep Entity Graph Parser ──────────────────

interface StepEntityRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly args: string;
  readonly refs: readonly string[];
}

interface StepCylinderRecord {
  readonly id: string;
  readonly label: string;
  readonly origin: Vec3Tuple;
  readonly axis: Vec3Tuple;
  readonly radius: number;
  readonly sameSense: boolean | null;
  readonly faceIds: readonly string[];
  readonly centroid: Vec3Tuple;
  readonly depthMm: number | undefined;
}

interface StepPlaneRecord {
  readonly id: string;
  readonly label: string;
  readonly origin: Vec3Tuple;
  readonly normal: Vec3Tuple;
  readonly centroid: Vec3Tuple;
  readonly faceIds: readonly string[];
}

interface StepBSplineRecord {
  readonly id: string;
  readonly label: string;
  readonly centroid: Vec3Tuple;
  readonly spanMm: number;
}

interface StepConicalRecord {
  readonly id: string;
  readonly label: string;
  readonly origin: Vec3Tuple;
  readonly axis: Vec3Tuple;
  readonly radius: number;
  readonly semiAngle: number;
  readonly sameSense: boolean | null;
}

interface StepToroidalRecord {
  readonly id: string;
  readonly label: string;
  readonly origin: Vec3Tuple;
  readonly majorRadius: number;
  readonly minorRadius: number;
}

interface StepProductRecord {
  readonly partNumber: string;
  readonly name: string;
}

interface StepBrepGraph {
  readonly schema: "AP214" | "AP242" | "UNKNOWN";
  readonly unitScaleToMm: number;
  readonly products: readonly StepProductRecord[];
  readonly surfaceCounts: BrepSurfaceCounts;
  readonly cylinders: readonly StepCylinderRecord[];
  readonly planes: readonly StepPlaneRecord[];
  readonly bSplines: readonly StepBSplineRecord[];
  readonly cones: readonly StepConicalRecord[];
  readonly tori: readonly StepToroidalRecord[];
  readonly aabb: {
    readonly minPt: Vec3Tuple;
    readonly maxPt: Vec3Tuple;
    readonly boundingBoxMm: [number, number, number];
  } | null;
  readonly roughnessHintUm: number | undefined;
}

function parseFloatingArgs(args: string): number[] {
  // Strip quoted strings and entity refs before reading raw numeric parameters
  const cleaned = args.replace(/'[^']*'/g, " ").replace(/#\d+/g, " ");
  const nums: number[] = [];
  const numRe = /([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = numRe.exec(cleaned)) !== null) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) nums.push(val);
  }
  return nums;
}

function inferCylinderKindFromLabel(label: string): "bore" | "boss" | null {
  const lower = label.toLowerCase();
  if (lower.includes("bore") || lower.includes("hole") || lower.includes("inner") || lower.includes("pocket")) {
    return "bore";
  }
  if (
    lower.includes("boss") ||
    lower.includes("stud") ||
    lower.includes("pin") ||
    lower.includes("shaft") ||
    lower.includes("outer")
  ) {
    return "boss";
  }
  return null;
}

function parseStepBrepGraph(stepText: string): StepBrepGraph {
  const schemaMatch = /FILE_SCHEMA\s*\(\s*\(\s*'([^']*)'/i.exec(stepText);
  const schemaText = (schemaMatch?.[1] ?? "").toUpperCase();
  const schema: "AP214" | "AP242" | "UNKNOWN" = schemaText.includes("AP242")
    ? "AP242"
    : schemaText.includes("AUTOMOTIVE_DESIGN") || schemaText.includes("AP214")
      ? "AP214"
      : "UNKNOWN";

  // Detect primary geometric unit scale: check GEOMETRIC_REPRESENTATION_CONTEXT -> unit ref
  const entities = new Map<string, StepEntityRecord>();
  const complexBodies = new Map<string, string>();
  const stmtRe = /#(\d+)\s*=\s*(?:([A-Za-z0-9_]+)\s*\(([\s\S]*?)\)|(\([\s\S]*?\)))\s*;/g;
  let match: RegExpExecArray | null;
  while ((match = stmtRe.exec(stepText)) !== null) {
    const id = `#${match[1]!}`;
    if (match[2]) {
      const type = match[2].toUpperCase();
      const args = match[3] ?? "";
      const name = /'([^']*)'/.exec(args)?.[1]?.trim() ?? "";
      const refs = Array.from(args.matchAll(/#(\d+)/g), (r) => `#${r[1]!}`);
      entities.set(id, { id, type, name, args, refs });
    } else if (match[4]) {
      const body = match[4];
      complexBodies.set(id, body);
      const innerType = /B_SPLINE_SURFACE/i.test(body)
        ? "B_SPLINE_SURFACE"
        : /GEOMETRIC_REPRESENTATION_CONTEXT/i.test(body)
          ? "GEOMETRIC_REPRESENTATION_CONTEXT"
          : "COMPLEX";
      const refs = Array.from(body.matchAll(/#(\d+)/g), (r) => `#${r[1]!}`);
      entities.set(id, { id, type: innerType, name: "", args: body, refs });
    }
  }

  let unitScaleToMm = 1;
  for (const [id, body] of complexBodies) {
    if (/GEOMETRIC_REPRESENTATION_CONTEXT/i.test(body)) {
      const refs = entities.get(id)?.refs ?? [];
      for (const r of refs) {
        const unitBody = complexBodies.get(r) ?? "";
        if (/LENGTH_UNIT/i.test(unitBody)) {
          if (/SI_UNIT\s*\(\s*\$\s*,\s*\.METRE\.\s*\)/i.test(unitBody) && !/\.MILLI\./i.test(unitBody)) {
            unitScaleToMm = 1000;
          } else {
            unitScaleToMm = 1;
          }
          break;
        }
      }
      break;
    }
  }

  const points = new Map<string, Vec3Tuple>();
  const dirs = new Map<string, Vec3Tuple>();
  const products: StepProductRecord[] = [];
  let roughnessHintUm: number | undefined;

  for (const ent of entities.values()) {
    if (ent.type === "CARTESIAN_POINT") {
      const m =
        /\(\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\)/.exec(
          ent.args,
        );
      if (m) {
        points.set(ent.id, [Number(m[1]) * unitScaleToMm, Number(m[2]) * unitScaleToMm, Number(m[3]) * unitScaleToMm]);
      }
    } else if (ent.type === "DIRECTION") {
      const m =
        /\(\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\)/.exec(
          ent.args,
        );
      if (m) {
        dirs.set(ent.id, norm3([Number(m[1]), Number(m[2]), Number(m[3])]));
      }
    } else if (ent.type === "PRODUCT") {
      const prodMatch = /^\s*'([^']*)'\s*,\s*'([^']*)'/.exec(ent.args);
      const partNumber = prodMatch?.[1]?.trim() || `STEP-PART-${products.length + 1}`;
      const name = prodMatch?.[2]?.trim() || partNumber;
      products.push({ partNumber, name });
    } else if (
      ent.type.includes("SURFACE_TEXTURE") ||
      ent.type === "DESCRIPTIVE_REPRESENTATION_ITEM" ||
      ent.type === "MEASURE_REPRESENTATION_ITEM" ||
      ent.type === "PROPERTY_DEFINITION"
    ) {
      const raMatch = /\bRa\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(?:um|µm)?/i.exec(ent.args);
      if (raMatch?.[1]) {
        const ra = Number(raMatch[1]);
        if (Number.isFinite(ra) && ra > 0) {
          roughnessHintUm = roughnessHintUm === undefined ? ra : Math.min(roughnessHintUm, ra);
        }
      }
    }
  }

  const placements = new Map<string, { origin: Vec3Tuple; axis: Vec3Tuple }>();
  for (const ent of entities.values()) {
    if (ent.type === "AXIS2_PLACEMENT_3D") {
      const origin = (ent.refs[0] ? points.get(ent.refs[0]) : undefined) ?? [0, 0, 0];
      const axis = (ent.refs[1] ? dirs.get(ent.refs[1]) : undefined) ?? [0, 0, 1];
      placements.set(ent.id, { origin, axis });
    }
  }

  const collectFacePoints = (faceEnt: StepEntityRecord): Vec3Tuple[] => {
    const facePts: Vec3Tuple[] = [];
    const seen = new Set<string>();
    const visit = (eid: string, depth: number): void => {
      if (depth > 8 || seen.has(eid)) return;
      seen.add(eid);
      const pt = points.get(eid);
      if (pt) {
        facePts.push(pt);
        return;
      }
      const e = entities.get(eid);
      if (!e) return;
      if (
        e.type === "FACE_OUTER_BOUND" ||
        e.type === "FACE_BOUND" ||
        e.type === "EDGE_LOOP" ||
        e.type === "POLY_LOOP" ||
        e.type === "VERTEX_LOOP" ||
        e.type === "ORIENTED_EDGE" ||
        e.type === "EDGE_CURVE" ||
        e.type === "SUBEDGE" ||
        e.type === "VERTEX_POINT"
      ) {
        for (const r of e.refs) visit(r, depth + 1);
      }
    };
    for (const r of faceEnt.refs) {
      visit(r, 0);
    }
    return facePts;
  };

  // Map each surface entity ID to all ADVANCED_FACE / FACE_SURFACE records referencing it
  const facesBySurfaceId = new Map<
    string,
    Array<{ faceId: string; name: string; sameSense: boolean | null; pts: Vec3Tuple[] }>
  >();
  for (const ent of entities.values()) {
    if (ent.type === "ADVANCED_FACE" || ent.type === "FACE_SURFACE") {
      let surfRef: string | undefined;
      for (const r of ent.refs) {
        const sub = entities.get(r);
        if (
          sub &&
          (sub.type === "PLANE" ||
            sub.type === "CYLINDRICAL_SURFACE" ||
            sub.type === "CONICAL_SURFACE" ||
            sub.type === "SPHERICAL_SURFACE" ||
            sub.type === "TOROIDAL_SURFACE" ||
            sub.type.startsWith("B_SPLINE_SURFACE"))
        ) {
          surfRef = r;
          break;
        }
      }
      if (!surfRef) continue;
      const sameSense = /\.F\.\s*$/i.test(ent.args.trim()) ? false : /\.T\.\s*$/i.test(ent.args.trim()) ? true : null;
      const pts = collectFacePoints(ent);
      const arr = facesBySurfaceId.get(surfRef) ?? [];
      arr.push({ faceId: ent.id, name: ent.name, sameSense, pts });
      facesBySurfaceId.set(surfRef, arr);
    }
  }

  let planarCount = 0;
  let cylCount = 0;
  let coneCount = 0;
  let sphereCount = 0;
  let torusCount = 0;
  let bSplineCount = 0;

  const cylinders: StepCylinderRecord[] = [];
  const planes: StepPlaneRecord[] = [];
  const bSplines: StepBSplineRecord[] = [];
  const cones: StepConicalRecord[] = [];
  const tori: StepToroidalRecord[] = [];

  for (const ent of entities.values()) {
    if (ent.type === "CYLINDRICAL_SURFACE") {
      cylCount++;
      const pl = (ent.refs[0] ? placements.get(ent.refs[0]) : undefined) ?? {
        origin: [0, 0, 0] as Vec3Tuple,
        axis: [0, 0, 1] as Vec3Tuple,
      };
      const nums = parseFloatingArgs(ent.args);
      const radius = (nums[0] ?? 5) * unitScaleToMm;
      const linkedFaces = facesBySurfaceId.get(ent.id) ?? [];
      const hasFalseSense = linkedFaces.some((f) => f.sameSense === false);
      const hasTrueSense = linkedFaces.some((f) => f.sameSense === true);
      const sameSense = hasFalseSense ? false : hasTrueSense ? true : null;

      let minAx = Infinity;
      let maxAx = -Infinity;
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let ptCount = 0;
      for (const lf of linkedFaces) {
        for (const p of lf.pts) {
          const ax = dot3(p, pl.axis);
          if (ax < minAx) minAx = ax;
          if (ax > maxAx) maxAx = ax;
          sx += p[0];
          sy += p[1];
          sz += p[2];
          ptCount++;
        }
      }
      const centroid: Vec3Tuple = ptCount > 0 ? [sx / ptCount, sy / ptCount, sz / ptCount] : pl.origin;
      const depthMm = ptCount >= 2 && maxAx > minAx ? maxAx - minAx : undefined;
      const combinedLabel = [ent.name, ...linkedFaces.map((f) => f.name)].filter((s) => s.length > 0).join(" ");

      cylinders.push({
        id: ent.id,
        label: combinedLabel,
        origin: pl.origin,
        axis: pl.axis,
        radius,
        sameSense,
        faceIds: linkedFaces.map((f) => f.faceId),
        centroid,
        depthMm,
      });
    } else if (ent.type === "PLANE") {
      planarCount++;
      const pl = (ent.refs[0] ? placements.get(ent.refs[0]) : undefined) ?? {
        origin: [0, 0, 0] as Vec3Tuple,
        axis: [0, 0, 1] as Vec3Tuple,
      };
      const linkedFaces = facesBySurfaceId.get(ent.id) ?? [];
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let ptCount = 0;
      for (const lf of linkedFaces) {
        for (const p of lf.pts) {
          sx += p[0];
          sy += p[1];
          sz += p[2];
          ptCount++;
        }
      }
      const centroid: Vec3Tuple = ptCount > 0 ? [sx / ptCount, sy / ptCount, sz / ptCount] : pl.origin;
      const combinedLabel = [ent.name, ...linkedFaces.map((f) => f.name)].filter((s) => s.length > 0).join(" ");
      planes.push({
        id: ent.id,
        label: combinedLabel,
        origin: pl.origin,
        normal: pl.axis,
        centroid,
        faceIds: linkedFaces.map((f) => f.faceId),
      });
    } else if (ent.type.startsWith("B_SPLINE_SURFACE")) {
      bSplineCount++;
      const ctrlPts: Vec3Tuple[] = [];
      for (const r of ent.refs) {
        const pt = points.get(r);
        if (pt) ctrlPts.push(pt);
      }
      const linkedFaces = facesBySurfaceId.get(ent.id) ?? [];
      for (const lf of linkedFaces) {
        for (const p of lf.pts) ctrlPts.push(p);
      }
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let bMinX = Infinity;
      let bMinY = Infinity;
      let bMinZ = Infinity;
      let bMaxX = -Infinity;
      let bMaxY = -Infinity;
      let bMaxZ = -Infinity;
      for (const p of ctrlPts) {
        sx += p[0];
        sy += p[1];
        sz += p[2];
        if (p[0] < bMinX) bMinX = p[0];
        if (p[1] < bMinY) bMinY = p[1];
        if (p[2] < bMinZ) bMinZ = p[2];
        if (p[0] > bMaxX) bMaxX = p[0];
        if (p[1] > bMaxY) bMaxY = p[1];
        if (p[2] > bMaxZ) bMaxZ = p[2];
      }
      const centroid: Vec3Tuple =
        ctrlPts.length > 0 ? [sx / ctrlPts.length, sy / ctrlPts.length, sz / ctrlPts.length] : [0, 0, 0];
      const spanMm = ctrlPts.length >= 2 ? Math.max(1, bMaxX - bMinX, bMaxY - bMinY, bMaxZ - bMinZ) : 40;
      const combinedLabel = [ent.name, ...linkedFaces.map((f) => f.name)].filter((s) => s.length > 0).join(" ");
      bSplines.push({
        id: ent.id,
        label: combinedLabel,
        centroid,
        spanMm,
      });
    } else if (ent.type === "CONICAL_SURFACE") {
      coneCount++;
      const pl = (ent.refs[0] ? placements.get(ent.refs[0]) : undefined) ?? {
        origin: [0, 0, 0] as Vec3Tuple,
        axis: [0, 0, 1] as Vec3Tuple,
      };
      const nums = parseFloatingArgs(ent.args);
      const radius = (nums[0] ?? 5) * unitScaleToMm;
      const semiAngle = nums[1] ?? 0.25;
      const linkedFaces = facesBySurfaceId.get(ent.id) ?? [];
      const sameSense = linkedFaces.some((f) => f.sameSense === false)
        ? false
        : linkedFaces.some((f) => f.sameSense === true)
          ? true
          : null;
      cones.push({
        id: ent.id,
        label: ent.name,
        origin: pl.origin,
        axis: pl.axis,
        radius,
        semiAngle,
        sameSense,
      });
    } else if (ent.type === "SPHERICAL_SURFACE") {
      sphereCount++;
    } else if (ent.type === "TOROIDAL_SURFACE") {
      torusCount++;
      const pl = (ent.refs[0] ? placements.get(ent.refs[0]) : undefined) ?? {
        origin: [0, 0, 0] as Vec3Tuple,
        axis: [0, 0, 1] as Vec3Tuple,
      };
      const nums = parseFloatingArgs(ent.args);
      tori.push({
        id: ent.id,
        label: ent.name,
        origin: pl.origin,
        majorRadius: (nums[0] ?? 10) * unitScaleToMm,
        minorRadius: (nums[1] ?? 2) * unitScaleToMm,
      });
    }
  }

  // Fallback AABB from all CARTESIAN_POINTs (and surface radii if needed)
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const p of points.values()) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }
  const aabb =
    Number.isFinite(minX) && points.size >= 2
      ? {
          minPt: [minX, minY, minZ] as Vec3Tuple,
          maxPt: [maxX, maxY, maxZ] as Vec3Tuple,
          boundingBoxMm: [
            roundNum(Math.max(1, maxX - minX), 4),
            roundNum(Math.max(1, maxY - minY), 4),
            roundNum(Math.max(1, maxZ - minZ), 4),
          ] as [number, number, number],
        }
      : null;

  return {
    schema,
    unitScaleToMm,
    products,
    surfaceCounts: {
      planar: planarCount,
      cylindrical: cylCount,
      conical: coneCount,
      spherical: sphereCount,
      toroidal: torusCount,
      bSpline: bSplineCount,
    },
    cylinders,
    planes,
    bSplines,
    cones,
    tori,
    aabb,
    roughnessHintUm,
  };
}

// ── Merge Path A + Path B & Attach AP242 PMI ─────────────────────────────

function scoreCalloutToFeature(
  callout: GdtCallout3D,
  feature: MutableRecognizedFeature,
  unitScaleToMm: number,
): number {
  let score = 0;

  // Characteristic-to-feature kind affinity
  switch (callout.characteristic) {
    case "cylindricity":
    case "concentricity":
    case "circular_runout":
    case "total_runout":
      if (feature.kind === "bore" || feature.kind === "boss") score += 40;
      else score -= 10;
      break;
    case "position":
      if (feature.kind === "bore" || feature.kind === "boss") score += callout.diametrical ? 35 : 20;
      else if (feature.kind === "pocket") score += 15;
      break;
    case "flatness":
    case "parallelism":
    case "perpendicularity":
      if (feature.kind === "planar_face" || feature.kind === "pocket" || feature.kind === "thin_wall") score += 35;
      else if (feature.kind === "bore") score += 10;
      break;
    case "profile_surface":
    case "profile_line":
      if (feature.kind === "overhang" || feature.sourceEntity === "B_SPLINE_SURFACE") score += 35;
      else if (feature.kind === "planar_face") score += 15;
      break;
    case "straightness":
      if (feature.kind === "boss" || feature.kind === "bore" || feature.kind === "thin_wall") score += 25;
      break;
  }

  // Name / label affinity
  const labelLower = `${callout.id} ${callout.label}`.toLowerCase();
  if (labelLower.includes(feature.kind.replace("_", " ")) || labelLower.includes(feature.kind)) {
    score += 30;
  }
  if (feature.kind === "bore" && (labelLower.includes("hole") || labelLower.includes("bore"))) {
    score += 25;
  }
  if (
    feature.kind === "overhang" &&
    (labelLower.includes("spline") || labelLower.includes("freeform") || labelLower.includes("surface"))
  ) {
    score += 25;
  }

  // Spatial anchor proximity
  if (feature.centroid) {
    const anchorMm: Vec3Tuple = [
      callout.anchor[0] * unitScaleToMm,
      callout.anchor[1] * unitScaleToMm,
      callout.anchor[2] * unitScaleToMm,
    ];
    const d = dist3(anchorMm, feature.centroid);
    score += Math.max(0, 30 - Math.min(30, d * 0.5));
  }

  return score;
}

function attachPmiToFeatures(
  features: MutableRecognizedFeature[],
  callouts: readonly GdtCallout3D[],
  unitScaleToMm: number,
  roughnessHintUm: number | undefined,
): void {
  if (features.length === 0) return;

  for (const callout of callouts) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < features.length; i++) {
      const s = scoreCalloutToFeature(callout, features[i]!, unitScaleToMm);
      if (s > bestScore) {
        bestScore = s;
        bestIdx = i;
      }
    }

    const target = features[bestIdx];
    if (!target) continue;

    // Zone tolerance in STEP AP242 is full zone width; bilateral +/- band is zone / 2
    const tolValMm = callout.tolerance * (callout.unit === "m" ? 1000 : 1);
    const halfBand = roundNum(Math.max(1e-5, tolValMm / 2), 6);

    if (!target.pmiMatched) {
      target.tolerancePlusMm = halfBand;
      target.toleranceMinusMm = halfBand;
      target.pmiMatched = true;
    } else {
      target.tolerancePlusMm = Math.min(target.tolerancePlusMm, halfBand);
      target.toleranceMinusMm = Math.min(target.toleranceMinusMm, halfBand);
    }

    target.qifCharacteristicId = target.qifCharacteristicId ?? callout.sourceRef ?? callout.id;
    target.pmiCalloutIds = [...(target.pmiCalloutIds ?? []), callout.id];

    // Refine roughness target from precision GD&T tolerances or explicit Ra hint
    if (roughnessHintUm !== undefined) {
      target.targetRoughnessRaUm = Math.min(target.targetRoughnessRaUm ?? roughnessHintUm, roughnessHintUm);
    } else if (halfBand <= 0.005) {
      target.targetRoughnessRaUm = Math.min(target.targetRoughnessRaUm ?? 0.4, 0.4);
    } else if (halfBand <= 0.015) {
      target.targetRoughnessRaUm = Math.min(target.targetRoughnessRaUm ?? 0.8, 0.8);
    }
  }
}

function buildFeaturesFromStepGraph(
  graph: StepBrepGraph,
  partIdPrefix: string,
  thinWallThresholdMm: number,
): MutableRecognizedFeature[] {
  const features: MutableRecognizedFeature[] = [];
  let featIdx = 1;

  for (const cyl of graph.cylinders) {
    const labelKind = inferCylinderKindFromLabel(cyl.label);
    const kind: "bore" | "boss" =
      cyl.sameSense === false ? "bore" : (labelKind ?? (cyl.sameSense === true ? "boss" : "bore"));
    const defs = defaultToleranceForKind(kind);
    features.push({
      featureId: `${partIdPrefix}-${kind}-${featIdx++}`,
      kind,
      nominalMm: roundNum(cyl.radius * 2, 4),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "CYLINDRICAL_SURFACE",
      axis: [roundNum(cyl.axis[0], 4), roundNum(cyl.axis[1], 4), roundNum(cyl.axis[2], 4)],
      centroid: [roundNum(cyl.centroid[0], 3), roundNum(cyl.centroid[1], 3), roundNum(cyl.centroid[2], 3)],
      ...(cyl.depthMm !== undefined ? { depthMm: roundNum(cyl.depthMm, 3) } : {}),
      ...(cyl.label ? { note: cyl.label } : {}),
    });
  }

  for (const bs of graph.bSplines) {
    const defs = defaultToleranceForKind("overhang");
    features.push({
      featureId: `${partIdPrefix}-freeform-${featIdx++}`,
      kind: "overhang",
      nominalMm: roundNum(bs.spanMm, 3),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "B_SPLINE_SURFACE",
      centroid: [roundNum(bs.centroid[0], 3), roundNum(bs.centroid[1], 3), roundNum(bs.centroid[2], 3)],
      note: bs.label ? `Freeform B_SPLINE_SURFACE: ${bs.label}` : "Freeform B_SPLINE_SURFACE",
    });
  }

  for (const cone of graph.cones) {
    const kind: "bore" | "boss" = cone.sameSense === false ? "bore" : "boss";
    const defs = defaultToleranceForKind(kind);
    features.push({
      featureId: `${partIdPrefix}-cone-${featIdx++}`,
      kind,
      nominalMm: roundNum(cone.radius * 2, 4),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "CONICAL_SURFACE",
      axis: [roundNum(cone.axis[0], 4), roundNum(cone.axis[1], 4), roundNum(cone.axis[2], 4)],
      centroid: [roundNum(cone.origin[0], 3), roundNum(cone.origin[1], 3), roundNum(cone.origin[2], 3)],
      note: `Conical taper semi-angle ${roundNum((cone.semiAngle * 180) / Math.PI, 2)} deg`,
    });
  }

  for (const tor of graph.tori) {
    const defs = defaultToleranceForKind("boss");
    features.push({
      featureId: `${partIdPrefix}-torus-${featIdx++}`,
      kind: "boss",
      nominalMm: roundNum(tor.majorRadius * 2, 4),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "TOROIDAL_SURFACE",
      centroid: [roundNum(tor.origin[0], 3), roundNum(tor.origin[1], 3), roundNum(tor.origin[2], 3)],
      note: `Toroidal fillet/ring minor R=${roundNum(tor.minorRadius, 3)} mm`,
    });
  }

  const maxSpan = graph.aabb ? Math.max(...graph.aabb.boundingBoxMm) : 25;
  const maxPlanes = graph.planes.slice(0, 4);
  for (const pl of maxPlanes) {
    const defs = defaultToleranceForKind("planar_face");
    const isInteriorPocket =
      graph.aabb !== null &&
      pl.normal[2] > 0.95 &&
      pl.centroid[2] > graph.aabb.minPt[2] + 0.5 &&
      pl.centroid[2] < graph.aabb.maxPt[2] - 0.5;
    const kind: BrepFeatureKind = isInteriorPocket ? "pocket" : "planar_face";
    features.push({
      featureId: `${partIdPrefix}-${kind === "pocket" ? "pocket" : "plane"}-${featIdx++}`,
      kind,
      nominalMm: roundNum(maxSpan, 3),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "PLANE",
      axis: [roundNum(pl.normal[0], 4), roundNum(pl.normal[1], 4), roundNum(pl.normal[2], 4)],
      centroid: [roundNum(pl.centroid[0], 3), roundNum(pl.centroid[1], 3), roundNum(pl.centroid[2], 3)],
      ...(pl.label ? { note: pl.label } : {}),
    });
  }

  if (graph.aabb) {
    const minDim = Math.min(...graph.aabb.boundingBoxMm);
    if (minDim > 0.05 && minDim < thinWallThresholdMm) {
      const defs = defaultToleranceForKind("thin_wall");
      features.push({
        featureId: `${partIdPrefix}-thin-wall-${featIdx++}`,
        kind: "thin_wall",
        nominalMm: roundNum(minDim, 3),
        tolerancePlusMm: defs.tol,
        toleranceMinusMm: defs.tol,
        targetRoughnessRaUm: defs.ra,
        sourceEntity: "CARTESIAN_POINT_AABB",
        note: `Minimum overall thickness ${roundNum(minDim, 3)} mm`,
      });
    }
  }

  if (features.length === 0) {
    const defs = defaultToleranceForKind("planar_face");
    features.push({
      featureId: `${partIdPrefix}-plane-${featIdx++}`,
      kind: "planar_face",
      nominalMm: roundNum(maxSpan, 3),
      tolerancePlusMm: defs.tol,
      toleranceMinusMm: defs.tol,
      targetRoughnessRaUm: defs.ra,
      sourceEntity: "STEP_DEFAULT",
    });
  }

  return features;
}

function mergeStepGraphIntoOcctFeatures(occtPart: OcctPartGeometry, graph: StepBrepGraph, partIdPrefix: string): void {
  let featIdx = occtPart.features.length + 1;

  // 1. Reconcile STEP CYLINDRICAL_SURFACE diameters (exact 2*R) with OCCT cylinder features
  for (const cyl of graph.cylinders) {
    const exactDiam = roundNum(cyl.radius * 2, 4);
    const match = occtPart.features.find((f) => {
      if (f.kind !== "bore" && f.kind !== "boss") return false;
      if (Math.abs(f.nominalMm - exactDiam) > Math.max(0.5, 0.1 * exactDiam)) return false;
      if (f.axis && Math.abs(dot3(f.axis, cyl.axis)) < 0.95) return false;
      if (f.centroid) {
        const delta = sub3(f.centroid, cyl.centroid);
        const along = dot3(delta, cyl.axis);
        const perp = Math.hypot(
          delta[0] - along * cyl.axis[0],
          delta[1] - along * cyl.axis[1],
          delta[2] - along * cyl.axis[2],
        );
        if (perp > Math.max(1.0, 0.25 * cyl.radius)) return false;
      }
      return true;
    });

    if (match) {
      match.nominalMm = exactDiam;
      match.sourceEntity = "CYLINDRICAL_SURFACE";
      if (cyl.sameSense === false) match.kind = "bore";
    } else {
      const labelKind = inferCylinderKindFromLabel(cyl.label);
      const kind: "bore" | "boss" = cyl.sameSense === false ? "bore" : (labelKind ?? "boss");
      const defs = defaultToleranceForKind(kind);
      occtPart.features.push({
        featureId: `${partIdPrefix}-${kind}-${featIdx++}`,
        kind,
        nominalMm: exactDiam,
        tolerancePlusMm: defs.tol,
        toleranceMinusMm: defs.tol,
        targetRoughnessRaUm: defs.ra,
        sourceEntity: "CYLINDRICAL_SURFACE",
        axis: [roundNum(cyl.axis[0], 4), roundNum(cyl.axis[1], 4), roundNum(cyl.axis[2], 4)],
        centroid: [roundNum(cyl.centroid[0], 3), roundNum(cyl.centroid[1], 3), roundNum(cyl.centroid[2], 3)],
        ...(cyl.depthMm !== undefined ? { depthMm: roundNum(cyl.depthMm, 3) } : {}),
      });
    }
  }

  // 2. Reconcile freeform B_SPLINE_SURFACE entities
  for (const bs of graph.bSplines) {
    const existingOh = occtPart.features.find((f) => f.kind === "overhang");
    if (existingOh && !existingOh.sourceEntity?.includes("B_SPLINE")) {
      existingOh.sourceEntity = "B_SPLINE_SURFACE";
      existingOh.note = existingOh.note
        ? `${existingOh.note}; backed by B_SPLINE_SURFACE`
        : "Freeform B_SPLINE_SURFACE";
    } else if (!existingOh) {
      const defs = defaultToleranceForKind("overhang");
      occtPart.features.push({
        featureId: `${partIdPrefix}-freeform-${featIdx++}`,
        kind: "overhang",
        nominalMm: roundNum(bs.spanMm, 3),
        tolerancePlusMm: defs.tol,
        toleranceMinusMm: defs.tol,
        targetRoughnessRaUm: defs.ra,
        sourceEntity: "B_SPLINE_SURFACE",
        centroid: [roundNum(bs.centroid[0], 3), roundNum(bs.centroid[1], 3), roundNum(bs.centroid[2], 3)],
        note: bs.label ? `Freeform B_SPLINE_SURFACE: ${bs.label}` : "Freeform B_SPLINE_SURFACE",
      });
    }
  }
}

function finalizeRecognizedFeatures(features: readonly MutableRecognizedFeature[]): BrepRecognizedFeature[] {
  return features.map((f) => ({
    featureId: f.featureId,
    kind: f.kind,
    nominalMm: f.nominalMm,
    tolerancePlusMm: f.tolerancePlusMm,
    toleranceMinusMm: f.toleranceMinusMm,
    ...(f.targetRoughnessRaUm !== undefined ? { targetRoughnessRaUm: f.targetRoughnessRaUm } : {}),
    ...(f.qifCharacteristicId !== undefined ? { qifCharacteristicId: f.qifCharacteristicId } : {}),
    ...(f.sourceEntity !== undefined ? { sourceEntity: f.sourceEntity } : {}),
    ...(f.axis !== undefined ? { axis: f.axis } : {}),
    ...(f.centroid !== undefined ? { centroid: f.centroid } : {}),
    ...(f.depthMm !== undefined ? { depthMm: f.depthMm } : {}),
    ...(f.areaMm2 !== undefined ? { areaMm2: f.areaMm2 } : {}),
    ...(f.pmiCalloutIds !== undefined ? { pmiCalloutIds: f.pmiCalloutIds } : {}),
    ...(f.note !== undefined ? { note: f.note } : {}),
  }));
}

function computeTightestTol(features: readonly BrepRecognizedFeature[]): number {
  let minTol = Infinity;
  for (const f of features) {
    const t = Math.min(Math.abs(f.tolerancePlusMm), Math.abs(f.toleranceMinusMm));
    if (t > 0 && t < minTol) minTol = t;
  }
  return Number.isFinite(minTol) ? minTol : 0.05;
}

function computeTargetRa(features: readonly BrepRecognizedFeature[]): number {
  let minRa = Infinity;
  for (const f of features) {
    if (f.targetRoughnessRaUm !== undefined && f.targetRoughnessRaUm > 0 && f.targetRoughnessRaUm < minRa) {
      minRa = f.targetRoughnessRaUm;
    }
  }
  return Number.isFinite(minRa) ? minRa : 1.6;
}

// ── Public API ───────────────────────────────────────────────────────────

/**
 * Extracts manufacturing B-Rep features and ASME Y14.5 / AP242 PMI tolerances from
 * an ISO 10303-21 STEP file (`string` or `Uint8Array`).
 *
 * Combines OpenCascade WASM tessellation (`occt-import-js`) when available with
 * exact Part 21 STEP B-Rep entity graph parsing and `extractStepGdtOverlay()`.
 */
export async function extractStepBrepFeatures(
  stepSource: string | Uint8Array,
  options?: BrepRecognitionOptions,
): Promise<BrepRecognitionResult> {
  const stepText = typeof stepSource === "string" ? stepSource : new TextDecoder().decode(stepSource);
  const stepBytes = typeof stepSource === "string" ? new TextEncoder().encode(stepSource) : stepSource;
  const thinWallThresholdMm = options?.thinWallThresholdMm ?? 2.5;
  const overhangAngleDeg = options?.overhangAngleDeg ?? 45;

  const warnings: string[] = [];
  const graph = parseStepBrepGraph(stepText);
  const gdtOverlay = extractStepGdtOverlay(stepText);

  let occtUsed = false;
  let occtGroups: Array<{ name: string; meshes: readonly OcctMesh[] }> = [];

  if (options?.useOcct !== false) {
    const occt = await getOcctImporter();
    if (occt) {
      try {
        const res = occt.ReadStepFile(stepBytes, null);
        if (res?.success !== false && Array.isArray(res?.meshes) && res.meshes.length > 0) {
          occtUsed = true;
          occtGroups = collectOcctMeshGroups(
            res,
            graph.products.map((p) => p.name),
          );
        } else {
          warnings.push("OCCT ReadStepFile returned no tessellated meshes; using STEP B-Rep entity graph fallback.");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`OCCT ReadStepFile failed (${msg}); using STEP B-Rep entity graph fallback.`);
      }
    } else {
      warnings.push("OCCT WASM importer unavailable; using STEP B-Rep entity graph fallback.");
    }
  }

  const parts: BrepPartRecognition[] = [];

  if (occtUsed && occtGroups.length > 0) {
    for (let i = 0; i < occtGroups.length; i++) {
      const grp = occtGroups[i]!;
      const prod = graph.products[i];
      const partName = prod?.name ?? grp.name;
      const partNumber = prod?.partNumber ?? partName;
      const partId = slugifyId(partNumber, `step-part-${i + 1}`);

      const occtPart = analyzeOcctMeshGroup(partName, grp.meshes, partId, thinWallThresholdMm, overhangAngleDeg);
      if (occtGroups.length === 1 || i === 0) {
        mergeStepGraphIntoOcctFeatures(occtPart, graph, partId);
      }
      if (occtPart.features.length === 0) {
        const defs = defaultToleranceForKind("planar_face");
        occtPart.features.push({
          featureId: `${partId}-plane-1`,
          kind: "planar_face",
          nominalMm: roundNum(Math.max(1, ...occtPart.boundingBoxMm), 3),
          tolerancePlusMm: defs.tol,
          toleranceMinusMm: defs.tol,
          targetRoughnessRaUm: defs.ra,
          sourceEntity: "OCCT_MESH",
        });
      }

      if (i === 0 || occtGroups.length === 1) {
        attachPmiToFeatures(occtPart.features, gdtOverlay.callouts, graph.unitScaleToMm, graph.roughnessHintUm);
      }

      const finalized = finalizeRecognizedFeatures(occtPart.features);
      parts.push({
        partId,
        partNumber,
        name: partName,
        boundingBoxMm: occtPart.boundingBoxMm,
        volumeMm3: occtPart.volumeMm3,
        surfaceAreaMm2: occtPart.surfaceAreaMm2,
        features: finalized,
        tightestToleranceMm: computeTightestTol(finalized),
        targetRoughnessRaUm: computeTargetRa(finalized),
        meshCount: occtPart.meshCount,
        surfaceCounts: graph.surfaceCounts,
      });
    }
  } else {
    // Path B fallback (when useOcct=false or STEP snippet has partial B-Rep topology)
    const fallbackProducts =
      graph.products.length > 0 ? graph.products : [{ partNumber: "STEP-PART-1", name: "STEP Part" }];
    const bbox = graph.aabb?.boundingBoxMm ?? [100, 80, 40];
    const [dx, dy, dz] = bbox;
    const estVol = roundNum(dx * dy * dz * 0.65, 3);
    const estArea = roundNum(2 * (dx * dy + dy * dz + dz * dx), 3);

    for (let i = 0; i < fallbackProducts.length; i++) {
      const prod = fallbackProducts[i]!;
      const partId = slugifyId(prod.partNumber, `step-part-${i + 1}`);
      const mutableFeatures =
        i === 0
          ? buildFeaturesFromStepGraph(graph, partId, thinWallThresholdMm)
          : [
              {
                featureId: `${partId}-plane-1`,
                kind: "planar_face" as const,
                nominalMm: roundNum(Math.max(dx, dy, dz), 3),
                tolerancePlusMm: 0.05,
                toleranceMinusMm: 0.05,
                targetRoughnessRaUm: 1.6,
                sourceEntity: "STEP_DEFAULT",
              },
            ];

      if (i === 0) {
        attachPmiToFeatures(mutableFeatures, gdtOverlay.callouts, graph.unitScaleToMm, graph.roughnessHintUm);
      }

      const finalized = finalizeRecognizedFeatures(mutableFeatures);
      parts.push({
        partId,
        partNumber: prod.partNumber,
        name: prod.name,
        boundingBoxMm: [dx, dy, dz],
        volumeMm3: estVol,
        surfaceAreaMm2: estArea,
        features: finalized,
        tightestToleranceMm: computeTightestTol(finalized),
        targetRoughnessRaUm: computeTargetRa(finalized),
        meshCount: 0,
        surfaceCounts: graph.surfaceCounts,
      });
    }
  }

  // Overall assembly bounding box, volume, and surface area
  const totalVol = roundNum(
    parts.reduce((acc, p) => acc + p.volumeMm3, 0),
    3,
  );
  const totalArea = roundNum(
    parts.reduce((acc, p) => acc + p.surfaceAreaMm2, 0),
    3,
  );
  const overallBbox: [number, number, number] =
    parts.length === 1
      ? [...parts[0]!.boundingBoxMm]
      : [
          roundNum(
            parts.reduce((m, p) => Math.max(m, p.boundingBoxMm[0]), 0),
            4,
          ),
          roundNum(
            parts.reduce((m, p) => Math.max(m, p.boundingBoxMm[1]), 0),
            4,
          ),
          roundNum(
            parts.reduce((m, p) => Math.max(m, p.boundingBoxMm[2]), 0),
            4,
          ),
        ];

  return {
    schema: graph.schema,
    occtUsed,
    parts,
    boundingBoxMm: overallBbox,
    volumeMm3: totalVol,
    surfaceAreaMm2: totalArea,
    gdtOverlay,
    warnings,
  };
}

function inferMaterialHintFromName(name: string, fallback = "Al-7075-T6"): string {
  const lower = name.toLowerCase();
  if (/ti[-_\s]?6al[-_\s]?4v|ti64|titanium/.test(lower)) return "Ti-6Al-4V";
  if (/in718|inconel/.test(lower)) return "IN718";
  if (/peek/.test(lower)) return "PEEK 450G";
  if (/sac305|fr4|pcb/.test(lower)) return "FR4 / SAC305";
  if (/5052/.test(lower)) return "Al-5052-H32";
  if (/steel|316l|17-4/.test(lower)) return "SS-316L";
  if (/7075|aluminum|aluminium/.test(lower)) return "Al-7075-T6";
  return fallback;
}

function estimateDensityKgM3(materialHint: string): number {
  const lower = materialHint.toLowerCase();
  if (lower.includes("ti")) return 4430;
  if (lower.includes("in718") || lower.includes("inconel")) return 8190;
  if (lower.includes("316") || lower.includes("steel") || lower.includes("17-4")) return 7900;
  if (lower.includes("peek") || lower.includes("polymer")) return 1300;
  if (lower.includes("fr4") || lower.includes("pcb") || lower.includes("sac")) return 1850;
  return 2810;
}

/**
 * Converts a {@link BrepRecognitionResult} into a JSON-serializable CAPP
 * `ProductAssemblySpec`-compatible structure (`assemblyId`, `name`, `parts[]`, `joins[]`).
 */
export function toManufacturingAssemblySpec(
  result: BrepRecognitionResult,
  options?: {
    readonly assemblyId?: string | undefined;
    readonly materialHint?: string | undefined;
    readonly annualVolume?: number | undefined;
  },
): ManufacturingAssemblySpecLike {
  const annualVolume = Math.max(1, options?.annualVolume ?? 1000);
  const firstName = result.parts[0]?.name ?? "STEP Assembly";
  const assemblyName = result.parts.length > 1 ? `${firstName} Assembly` : firstName;
  const assemblyId = options?.assemblyId ?? slugifyId(assemblyName, "step-brep-assembly");

  const parts: ManufacturingPartSpecLike[] = result.parts.map((p) => {
    const materialHint = options?.materialHint ?? inferMaterialHintFromName(p.name);
    const density = estimateDensityKgM3(materialHint);
    const massKg = roundNum(p.volumeMm3 * 1e-9 * density, 6);

    const features: ManufacturingFeatureSpecLike[] = p.features.map((f) => ({
      featureId: f.featureId,
      kind: f.kind,
      nominalMm: f.nominalMm,
      tolerancePlusMm: f.tolerancePlusMm,
      toleranceMinusMm: f.toleranceMinusMm,
      ...(f.targetRoughnessRaUm !== undefined ? { targetRoughnessRaUm: f.targetRoughnessRaUm } : {}),
      ...(f.qifCharacteristicId !== undefined ? { qifCharacteristicId: f.qifCharacteristicId } : {}),
    }));

    return {
      partId: p.partId,
      partNumber: p.partNumber,
      name: p.name,
      materialHint,
      boundingBoxMm: [...p.boundingBoxMm] as [number, number, number],
      volumeMm3: p.volumeMm3,
      massKg,
      annualVolume,
      features,
      tightestToleranceMm: p.tightestToleranceMm,
      targetRoughnessRaUm: p.targetRoughnessRaUm,
    };
  });

  return {
    assemblyId,
    name: assemblyName,
    targetUnitsPerYear: annualVolume,
    shiftsPerDay: 2,
    operatingDaysPerYear: 250,
    parts,
    joins: [],
  };
}
