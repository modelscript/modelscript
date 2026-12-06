// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Structural FEA Exporter (CalculiX / Abaqus `.inp`).
 *
 * Extracts structural IFC elements (`IFCBEAM`, `IFCCOLUMN`, `IFCSLAB`, `IFCWALL`,
 * `IFCFOOTING`, `IFCPLATE`, `IFCMEMBER`), generates a valid CalculiX `.inp` finite
 * element deck (`C3D4` 4-node tetrahedra & `S3` 3-node shell triangles), and
 * performs analytical Euler-Bernoulli deflection & von Mises stress screening.
 */

import { compileIfcToMeshes } from "@modelscript/cad/ifc-compiler";
import { extractParamString } from "../ifc-utils.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcSerializedMesh } from "../types.js";

/** IFC structural entity types extracted by the FEA exporter. */
export const STRUCTURAL_IFC_TYPES = [
  "IFCBEAM",
  "IFCCOLUMN",
  "IFCSLAB",
  "IFCWALL",
  "IFCFOOTING",
  "IFCPLATE",
  "IFCMEMBER",
] as const;

export type StructuralIfcType = (typeof STRUCTURAL_IFC_TYPES)[number];

const STRUCTURAL_TYPE_SET = new Set<string>(STRUCTURAL_IFC_TYPES);

/** Material mechanical properties used in CalculiX cards and analytical screening. */
export interface FeaMaterialProperties {
  name: string;
  youngsModulusPa: number;
  poissonsRatio: number;
  densityKgPerM3: number;
  yieldStrengthPa: number;
}

/** Configuration options for {@link exportIfcToCalculixFea}. */
export interface FeaExportOptions {
  /** Gravitational acceleration magnitude in m/s² (default `9.81`). */
  gravityMs2?: number | undefined;
  /** Superimposed floor/roof live load in Pa for tributary screening (default `2500`). */
  superimposedLiveLoadPa?: number | undefined;
  /** Vertical tolerance in meters for identifying base boundary nodes (default `0.05`). */
  baseToleranceM?: number | undefined;
  /** Element formulation for elevated slabs (`"S3"` default, or `"C3D4"`). */
  slabElementType?: "S3" | "C3D4" | undefined;
  /** Optional custom heading text for `*HEADING`. */
  heading?: string | undefined;
}

/** Analytical structural screening result for a single IFC member. */
export interface FeaMemberScreening {
  entityId: number;
  globalId?: string | undefined;
  name: string;
  ifcType: string;
  elementType: "C3D4" | "S3";
  materialName: string;
  youngsModulusPa: number;
  densityKgPerM3: number;
  aabb: {
    min: [number, number, number];
    max: [number, number, number];
  };
  spanM: number;
  widthM: number;
  depthOrThicknessM: number;
  crossSectionAreaM2: number;
  volumeM3: number;
  massKg: number;
  tributaryGravityLoadN: number;
  maxDeflectionM: number;
  deflectionSpanRatio: number;
  axialStressPa: number;
  bendingStressPa: number;
  vonMisesStressPa: number;
  utilizationRatio: number;
}

/** Complete output returned by {@link exportIfcToCalculixFea}. */
export interface IfcFeaExportResult {
  calculixInp: string;
  nodeCount: number;
  elementCount: number;
  c3d4ElementCount: number;
  s3ElementCount: number;
  baseNodeCount: number;
  baseElevationM: number;
  materials: FeaMaterialProperties[];
  members: FeaMemberScreening[];
  summary: {
    totalVolumeM3: number;
    totalMassKg: number;
    totalGravityLoadN: number;
    maxDeflectionM: number;
    maxVonMisesStressPa: number;
    maxUtilizationRatio: number;
  };
}

const MATERIAL_CONCRETE: FeaMaterialProperties = {
  name: "CONCRETE_C30",
  youngsModulusPa: 30e9,
  poissonsRatio: 0.2,
  densityKgPerM3: 2400,
  yieldStrengthPa: 20e6,
};

const MATERIAL_STEEL: FeaMaterialProperties = {
  name: "STRUCTURAL_STEEL_S355",
  youngsModulusPa: 210e9,
  poissonsRatio: 0.3,
  densityKgPerM3: 7850,
  yieldStrengthPa: 355e6,
};

const MATERIAL_TIMBER: FeaMaterialProperties = {
  name: "STRUCTURAL_TIMBER_C24",
  youngsModulusPa: 11e9,
  poissonsRatio: 0.35,
  densityKgPerM3: 500,
  yieldStrengthPa: 24e6,
};

const MATERIAL_MASONRY: FeaMaterialProperties = {
  name: "MASONRY_CLAY",
  youngsModulusPa: 12e9,
  poissonsRatio: 0.2,
  densityKgPerM3: 1800,
  yieldStrengthPa: 10e6,
};

function sanitizeCalculixSetName(raw: string, fallback: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    const isAlphaNum = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95;
    out += isAlphaNum ? raw[i]!.toUpperCase() : "_";
  }
  if (out.length === 0) return fallback;
  const c0 = out.charCodeAt(0);
  if (!(c0 >= 65 && c0 <= 90)) return `E_${out}`;
  return out;
}

function resolveMaterialForElement(
  index: IfcDocumentIndex,
  entity: IfcEntityRecord | undefined,
  ifcType: string,
): FeaMaterialProperties {
  const matNames = entity ? (index.materialsByElementId.get(entity.id) ?? []) : [];
  const joined = matNames.join(" ").toLowerCase();

  if (joined.includes("steel") || joined.includes("metal") || joined.includes("iron") || joined.includes("alum")) {
    return MATERIAL_STEEL;
  }
  if (joined.includes("timber") || joined.includes("wood") || joined.includes("glulam")) {
    return MATERIAL_TIMBER;
  }
  if (joined.includes("brick") || joined.includes("masonry") || joined.includes("cmu")) {
    return MATERIAL_MASONRY;
  }
  if (joined.includes("concrete") || joined.includes("rc") || joined.includes("precast")) {
    return MATERIAL_CONCRETE;
  }

  // Type-driven structural defaults when no explicit IfcMaterial is assigned
  if (ifcType === "IFCPLATE" || ifcType === "IFCMEMBER" || ifcType === "IFCBEAM") {
    return MATERIAL_STEEL;
  }
  return MATERIAL_CONCRETE;
}

function isBaseOrFoundationSlab(entity: IfcEntityRecord | undefined, minZ: number, globalMinZ: number): boolean {
  const predefined = entity ? (extractParamString(entity.args[8]) ?? "").toUpperCase() : "";
  const name = entity ? (extractParamString(entity.args[2]) ?? "").toLowerCase() : "";
  if (predefined === "BASESLAB") return true;
  if (name.includes("ground") || name.includes("foundation")) return true;
  return Math.abs(minZ - globalMinZ) <= 0.25 && predefined !== "ROOF";
}

function chooseElementType(
  ifcType: string,
  entity: IfcEntityRecord | undefined,
  minZ: number,
  globalMinZ: number,
  slabElementType: "S3" | "C3D4",
): "C3D4" | "S3" {
  if (ifcType === "IFCPLATE") return "S3";
  if (ifcType === "IFCSLAB" && slabElementType === "S3" && !isBaseOrFoundationSlab(entity, minZ, globalMinZ)) {
    return "S3";
  }
  return "C3D4";
}

interface NodeRegistry {
  coords: Array<[number, number, number]>;
  keyToId: Map<string, number>;
}

function getOrAddNode(reg: NodeRegistry, x: number, y: number, z: number): number {
  const key = `${x.toFixed(4)},${y.toFixed(4)},${z.toFixed(4)}`;
  const existing = reg.keyToId.get(key);
  if (existing !== undefined) return existing;
  const id = reg.coords.length + 1;
  reg.coords.push([x, y, z]);
  reg.keyToId.set(key, id);
  return id;
}

function emitHexAsFiveTets(
  reg: NodeRegistry,
  min: [number, number, number],
  max: [number, number, number],
): Array<[number, number, number, number]> {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const n0 = getOrAddNode(reg, x0, y0, z0);
  const n1 = getOrAddNode(reg, x1, y0, z0);
  const n2 = getOrAddNode(reg, x1, y1, z0);
  const n3 = getOrAddNode(reg, x0, y1, z0);
  const n4 = getOrAddNode(reg, x0, y0, z1);
  const n5 = getOrAddNode(reg, x1, y0, z1);
  const n6 = getOrAddNode(reg, x1, y1, z1);
  const n7 = getOrAddNode(reg, x0, y1, z1);

  return [
    [n0, n1, n3, n4],
    [n1, n2, n3, n6],
    [n1, n4, n5, n6],
    [n3, n4, n6, n7],
    [n1, n3, n4, n6],
  ];
}

function emitPlanarShellGrid(
  reg: NodeRegistry,
  min: [number, number, number],
  max: [number, number, number],
): Array<[number, number, number]> {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;

  // Subdivide into a 2x2 quad grid (8 S3 triangles) on the structural reference plane
  const tris: Array<[number, number, number]> = [];
  if (dz <= dx && dz <= dy) {
    // Horizontal plate / slab: place shell nodes at bottom plane z0 so it ties into supporting walls/beams
    const zRef = z0;
    const grid: number[][] = [];
    for (let ix = 0; ix <= 2; ix++) {
      const row: number[] = [];
      const x = x0 + (dx * ix) / 2;
      for (let iy = 0; iy <= 2; iy++) {
        const y = y0 + (dy * iy) / 2;
        row.push(getOrAddNode(reg, x, y, zRef));
      }
      grid.push(row);
    }
    for (let ix = 0; ix < 2; ix++) {
      for (let iy = 0; iy < 2; iy++) {
        const a = grid[ix]![iy]!;
        const b = grid[ix + 1]![iy]!;
        const c = grid[ix + 1]![iy + 1]!;
        const d = grid[ix]![iy + 1]!;
        tris.push([a, b, c], [a, c, d]);
      }
    }
  } else {
    // Vertical plate: place shell nodes at mid-thickness
    const useX = dx <= dy;
    const grid: number[][] = [];
    for (let iu = 0; iu <= 2; iu++) {
      const row: number[] = [];
      const u = useX ? y0 + (dy * iu) / 2 : x0 + (dx * iu) / 2;
      for (let iv = 0; iv <= 2; iv++) {
        const v = z0 + (dz * iv) / 2;
        row.push(useX ? getOrAddNode(reg, (x0 + x1) * 0.5, u, v) : getOrAddNode(reg, u, (y0 + y1) * 0.5, v));
      }
      grid.push(row);
    }
    for (let iu = 0; iu < 2; iu++) {
      for (let iv = 0; iv < 2; iv++) {
        const a = grid[iu]![iv]!;
        const b = grid[iu + 1]![iv]!;
        const c = grid[iu + 1]![iv + 1]!;
        const d = grid[iu]![iv + 1]!;
        tris.push([a, b, c], [a, c, d]);
      }
    }
  }
  return tris;
}

function collectStructuralMeshes(index: IfcDocumentIndex, meshes: readonly IfcSerializedMesh[]): IfcSerializedMesh[] {
  const byId = new Map<number, IfcSerializedMesh>();
  for (const m of meshes) {
    if (STRUCTURAL_TYPE_SET.has(m.ifcType)) {
      byId.set(m.id, m);
    }
  }

  let hasMissing = false;
  for (const t of STRUCTURAL_IFC_TYPES) {
    for (const ent of index.entitiesByType.get(t) ?? []) {
      if (!byId.has(ent.id)) {
        hasMissing = true;
        break;
      }
    }
    if (hasMissing) break;
  }

  if (hasMissing) {
    const compiled = compileIfcToMeshes(index, { applyVoids: false, includeSpaces: false });
    for (const m of compiled) {
      if (STRUCTURAL_TYPE_SET.has(m.ifcType) && !byId.has(m.id)) {
        byId.set(m.id, m);
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => a.id - b.id);
}

/**
 * Exports structural IFC elements (`IFCBEAM`, `IFCCOLUMN`, `IFCSLAB`, `IFCWALL`,
 * `IFCFOOTING`, `IFCPLATE`, `IFCMEMBER`) to a CalculiX/Abaqus `.inp` FEA deck
 * and computes analytical structural screening metrics.
 */
export function exportIfcToCalculixFea(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  options: FeaExportOptions = {},
): IfcFeaExportResult {
  const gravityMs2 = options.gravityMs2 ?? 9.81;
  const liveLoadPa = options.superimposedLiveLoadPa ?? 2500;
  const baseToleranceM = options.baseToleranceM ?? 0.05;
  const slabElementType = options.slabElementType ?? "S3";

  const structuralMeshes = collectStructuralMeshes(index, meshes);

  let globalMinZ = Infinity;
  for (const m of structuralMeshes) {
    if (m.aabb.min[2] < globalMinZ) globalMinZ = m.aabb.min[2];
  }
  if (!Number.isFinite(globalMinZ)) globalMinZ = 0;

  const reg: NodeRegistry = { coords: [], keyToId: new Map() };
  const materialsMap = new Map<string, FeaMaterialProperties>();
  const members: FeaMemberScreening[] = [];

  interface EmittedElementBlock {
    elsetName: string;
    elementType: "C3D4" | "S3";
    materialName: string;
    thicknessM: number;
    elements: Array<{ id: number; nodes: number[] }>;
  }

  const elementBlocks: EmittedElementBlock[] = [];
  let nextElemId = 1;
  let c3d4ElementCount = 0;
  let s3ElementCount = 0;

  for (const mesh of structuralMeshes) {
    const entity = index.entitiesById.get(mesh.id);
    const min: [number, number, number] = [mesh.aabb.min[0], mesh.aabb.min[1], mesh.aabb.min[2]];
    const max: [number, number, number] = [
      Math.max(mesh.aabb.max[0], min[0] + 0.01),
      Math.max(mesh.aabb.max[1], min[1] + 0.01),
      Math.max(mesh.aabb.max[2], min[2] + 0.01),
    ];

    const dx = max[0] - min[0];
    const dy = max[1] - min[1];
    const dz = max[2] - min[2];

    const material = resolveMaterialForElement(index, entity, mesh.ifcType);
    materialsMap.set(material.name, material);

    const elementType = chooseElementType(mesh.ifcType, entity, min[2], globalMinZ, slabElementType);
    const elsetName = sanitizeCalculixSetName(`E_${mesh.ifcType}_${mesh.id}`, `E_ELEM_${mesh.id}`);

    const blockElements: Array<{ id: number; nodes: number[] }> = [];
    if (elementType === "C3D4") {
      for (const tet of emitHexAsFiveTets(reg, min, max)) {
        blockElements.push({ id: nextElemId++, nodes: tet });
        c3d4ElementCount++;
      }
    } else {
      for (const tri of emitPlanarShellGrid(reg, min, max)) {
        blockElements.push({ id: nextElemId++, nodes: tri });
        s3ElementCount++;
      }
    }

    const shellThickness = Math.max(0.01, Math.min(dx, dy, dz));
    elementBlocks.push({
      elsetName,
      elementType,
      materialName: material.name,
      thicknessM: shellThickness,
      elements: blockElements,
    });

    // Analytical structural screening
    const volumeM3 = dx * dy * dz;
    const massKg = volumeM3 * material.densityKgPerM3;
    const selfWeightN = massKg * gravityMs2;

    const isVerticalMember = mesh.ifcType === "IFCCOLUMN" || mesh.ifcType === "IFCWALL";
    const isFoundation = mesh.ifcType === "IFCFOOTING";

    let spanM: number;
    let widthM: number;
    let depthOrThicknessM: number;
    let crossSectionAreaM2: number;
    let tributaryAreaM2: number;

    if (isVerticalMember) {
      spanM = dz;
      widthM = Math.max(dx, dy);
      depthOrThicknessM = Math.min(dx, dy);
      crossSectionAreaM2 = dx * dy;
      // Tributary supported floor strip (~2.5 m strip width along wall/column)
      tributaryAreaM2 = mesh.ifcType === "IFCCOLUMN" ? Math.max(9.0, dx * dy * 16) : Math.max(dx, dy) * 2.5;
    } else if (isFoundation) {
      spanM = Math.max(dx, dy);
      widthM = Math.min(dx, dy);
      depthOrThicknessM = dz;
      crossSectionAreaM2 = dx * dy;
      tributaryAreaM2 = dx * dy * 4.0;
    } else {
      // Horizontal flexural member: IFCBEAM, IFCSLAB, IFCPLATE, IFCMEMBER
      spanM = Math.max(dx, dy);
      widthM = Math.min(dx, dy);
      depthOrThicknessM = dz;
      crossSectionAreaM2 = widthM * depthOrThicknessM;
      tributaryAreaM2 = mesh.ifcType === "IFCBEAM" || mesh.ifcType === "IFCMEMBER" ? spanM * 3.0 : dx * dy;
    }

    const tributaryGravityLoadN = selfWeightN + liveLoadPa * tributaryAreaM2;

    let maxDeflectionM: number;
    let axialStressPa: number;
    let bendingStressPa: number;
    let shearStressPa: number;

    if (isVerticalMember || isFoundation) {
      axialStressPa = tributaryGravityLoadN / Math.max(crossSectionAreaM2, 1e-6);
      maxDeflectionM =
        (tributaryGravityLoadN * spanM) / (material.youngsModulusPa * Math.max(crossSectionAreaM2, 1e-6));
      // Nominal 5% accidental eccentricity bending
      const momentNm = tributaryGravityLoadN * 0.05 * depthOrThicknessM;
      const sectionModulus = (widthM * depthOrThicknessM * depthOrThicknessM) / 6;
      bendingStressPa = momentNm / Math.max(sectionModulus, 1e-9);
      shearStressPa = (0.05 * tributaryGravityLoadN) / Math.max(crossSectionAreaM2, 1e-6);
    } else {
      // Simply supported Euler-Bernoulli beam/one-way slab strip under UDL w = W / L
      const effectiveSpan = Math.max(spanM, 0.05);
      const wNPerM = tributaryGravityLoadN / effectiveSpan;
      const inertiaM4 = (widthM * Math.pow(depthOrThicknessM, 3)) / 12;
      maxDeflectionM =
        (5 * wNPerM * Math.pow(effectiveSpan, 4)) / (384 * material.youngsModulusPa * Math.max(inertiaM4, 1e-12));

      const mMaxNm = (wNPerM * effectiveSpan * effectiveSpan) / 8;
      const c = depthOrThicknessM * 0.5;
      bendingStressPa = (mMaxNm * c) / Math.max(inertiaM4, 1e-12);
      axialStressPa = 0;
      const vMaxN = tributaryGravityLoadN * 0.5;
      shearStressPa = (1.5 * vMaxN) / Math.max(crossSectionAreaM2, 1e-6);
    }

    const totalNormalStress = axialStressPa + bendingStressPa;
    const vonMisesStressPa = Math.sqrt(totalNormalStress * totalNormalStress + 3 * shearStressPa * shearStressPa);
    const utilizationRatio = vonMisesStressPa / material.yieldStrengthPa;
    const deflectionSpanRatio = maxDeflectionM > 1e-12 ? spanM / maxDeflectionM : Infinity;

    members.push({
      entityId: mesh.id,
      ...(mesh.globalId !== undefined ? { globalId: mesh.globalId } : {}),
      name: mesh.name,
      ifcType: mesh.ifcType,
      elementType,
      materialName: material.name,
      youngsModulusPa: material.youngsModulusPa,
      densityKgPerM3: material.densityKgPerM3,
      aabb: { min, max },
      spanM,
      widthM,
      depthOrThicknessM,
      crossSectionAreaM2,
      volumeM3,
      massKg,
      tributaryGravityLoadN,
      maxDeflectionM,
      deflectionSpanRatio,
      axialStressPa,
      bendingStressPa,
      vonMisesStressPa,
      utilizationRatio,
    });
  }

  // Identify base nodes at globalMinZ
  let actualMinZ = Infinity;
  for (const [, , z] of reg.coords) {
    if (z < actualMinZ) actualMinZ = z;
  }
  const baseElevationM = Number.isFinite(actualMinZ) ? actualMinZ : 0;

  const baseNodeIds: number[] = [];
  for (let i = 0; i < reg.coords.length; i++) {
    if (reg.coords[i]![2] <= baseElevationM + baseToleranceM) {
      baseNodeIds.push(i + 1);
    }
  }

  // Format CalculiX .inp deck
  const projectName =
    extractParamString(index.entitiesByType.get("IFCPROJECT")?.[0]?.args[2]) ?? "IFC_STRUCTURAL_MODEL";
  const heading = options.heading ?? `ModelScript Structural FEA Export - ${projectName}`;

  const lines: string[] = [];
  lines.push("*HEADING");
  lines.push(heading);
  lines.push("** Units: SI (m, kg, s, N, Pa)");

  lines.push("*NODE, NSET=N_ALL");
  for (let i = 0; i < reg.coords.length; i++) {
    const [x, y, z] = reg.coords[i]!;
    lines.push(`${i + 1}, ${x.toFixed(6)}, ${y.toFixed(6)}, ${z.toFixed(6)}`);
  }

  for (const blk of elementBlocks) {
    lines.push(`*ELEMENT, TYPE=${blk.elementType}, ELSET=${blk.elsetName}`);
    for (const el of blk.elements) {
      lines.push(`${el.id}, ${el.nodes.join(", ")}`);
    }
  }

  if (elementBlocks.length > 0) {
    lines.push("*ELSET, ELSET=E_ALL");
    const elsetChunks: string[] = [];
    for (const blk of elementBlocks) elsetChunks.push(blk.elsetName);
    for (let i = 0; i < elsetChunks.length; i += 8) {
      lines.push(elsetChunks.slice(i, i + 8).join(", "));
    }
  }

  if (baseNodeIds.length > 0) {
    lines.push("*NSET, NSET=N_BASE");
    for (let i = 0; i < baseNodeIds.length; i += 10) {
      lines.push(baseNodeIds.slice(i, i + 10).join(", "));
    }
  }

  const materials = Array.from(materialsMap.values());
  for (const mat of materials) {
    lines.push(`*MATERIAL, NAME=${mat.name}`);
    lines.push("*ELASTIC");
    lines.push(`${mat.youngsModulusPa.toExponential(4)}, ${mat.poissonsRatio.toFixed(3)}`);
    lines.push("*DENSITY");
    lines.push(`${mat.densityKgPerM3.toFixed(2)}`);
  }

  for (const blk of elementBlocks) {
    if (blk.elementType === "C3D4") {
      lines.push(`*SOLID SECTION, ELSET=${blk.elsetName}, MATERIAL=${blk.materialName}`);
    } else {
      lines.push(`*SHELL SECTION, ELSET=${blk.elsetName}, MATERIAL=${blk.materialName}`);
      lines.push(`${blk.thicknessM.toFixed(4)}`);
    }
  }

  lines.push("*STEP");
  lines.push("*STATIC");
  if (baseNodeIds.length > 0) {
    lines.push("*BOUNDARY");
    lines.push("N_BASE, 1, 3, 0.0");
  }
  if (elementBlocks.length > 0) {
    lines.push("*DLOAD");
    lines.push(`E_ALL, GRAV, ${gravityMs2.toFixed(4)}, 0.0, 0.0, -1.0`);
  }
  lines.push("*NODE FILE");
  lines.push("U");
  lines.push("*EL FILE");
  lines.push("S");
  lines.push("*END STEP");

  let totalVolumeM3 = 0;
  let totalMassKg = 0;
  let totalGravityLoadN = 0;
  let maxDeflectionM = 0;
  let maxVonMisesStressPa = 0;
  let maxUtilizationRatio = 0;

  for (const m of members) {
    totalVolumeM3 += m.volumeM3;
    totalMassKg += m.massKg;
    totalGravityLoadN += m.tributaryGravityLoadN;
    if (m.maxDeflectionM > maxDeflectionM) maxDeflectionM = m.maxDeflectionM;
    if (m.vonMisesStressPa > maxVonMisesStressPa) maxVonMisesStressPa = m.vonMisesStressPa;
    if (m.utilizationRatio > maxUtilizationRatio) maxUtilizationRatio = m.utilizationRatio;
  }

  return {
    calculixInp: `${lines.join("\n")}\n`,
    nodeCount: reg.coords.length,
    elementCount: c3d4ElementCount + s3ElementCount,
    c3d4ElementCount,
    s3ElementCount,
    baseNodeCount: baseNodeIds.length,
    baseElevationM,
    materials,
    members,
    summary: {
      totalVolumeM3,
      totalMassKg,
      totalGravityLoadN,
      maxDeflectionM,
      maxVonMisesStressPa,
      maxUtilizationRatio,
    },
  };
}
