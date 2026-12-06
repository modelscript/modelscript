// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mechanical & Multiphysics CAE Field/Solver/Materials Formats:
 *  - VTK Legacy ASCII & VTU XML mesh/field parser & serializer
 *  - Exodus II JSON/ASCII block descriptor parser
 *  - ANSYS Fluent (.jou), MOOSE (.i HIT), and Code_Aster (.comm) parsers
 *  - MatML 3.1 XML material property & Basquin S-N fatigue life evaluator
 *  - glTF 2.0 JSON mesh exporter from GmshMesh
 */

import { extractFirstElementText, extractXmlElements } from "../biochem/xml-utils.js";
import type { GmshMesh } from "./gmsh.js";

// ── VTK Legacy ASCII & VTU XML ──────────────────────────────────────────

export interface VtkField {
  name: string;
  components: number;
  values: number[];
}

export interface VtkUnstructuredMesh {
  title: string;
  points: Array<[number, number, number]>;
  cells: number[][];
  cellTypes: number[];
  pointData: Record<string, VtkField>;
  cellData: Record<string, VtkField>;
}

export function parseVtkLegacy(text: string): VtkUnstructuredMesh {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const title = lines[1] ?? "VTK Dataset";
  const points: Array<[number, number, number]> = [];
  const cells: number[][] = [];
  const cellTypes: number[] = [];
  const pointData: Record<string, VtkField> = {};
  const cellData: Record<string, VtkField> = {};

  let i = 0;
  let activeScope: "POINT" | "CELL" | "" = "";

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith("POINTS ")) {
      const count = Number(line.split(/\s+/)[1]);
      const nums: number[] = [];
      i++;
      while (i < lines.length && nums.length < count * 3) {
        nums.push(...lines[i]!.split(/\s+/).map(Number));
        i++;
      }
      for (let p = 0; p < count; p++) {
        points.push([nums[p * 3] ?? 0, nums[p * 3 + 1] ?? 0, nums[p * 3 + 2] ?? 0]);
      }
      continue;
    }
    if (line.startsWith("CELLS ")) {
      const count = Number(line.split(/\s+/)[1]);
      i++;
      for (let c = 0; c < count && i < lines.length; c++, i++) {
        const parts = lines[i]!.split(/\s+/).map(Number);
        cells.push(parts.slice(1, 1 + (parts[0] ?? 0)));
      }
      continue;
    }
    if (line.startsWith("CELL_TYPES ")) {
      const count = Number(line.split(/\s+/)[1]);
      i++;
      while (i < lines.length && cellTypes.length < count) {
        cellTypes.push(...lines[i]!.split(/\s+/).map(Number));
        i++;
      }
      continue;
    }
    if (line.startsWith("POINT_DATA ")) {
      activeScope = "POINT";
      i++;
      continue;
    }
    if (line.startsWith("CELL_DATA ")) {
      activeScope = "CELL";
      i++;
      continue;
    }
    if (line.startsWith("SCALARS ") && activeScope) {
      const parts = line.split(/\s+/);
      const name = parts[1] ?? "scalar";
      const comps = Number(parts[3] ?? 1);
      i++;
      if (lines[i]?.startsWith("LOOKUP_TABLE")) i++;
      const expected = (activeScope === "POINT" ? points.length : cells.length) * comps;
      const vals: number[] = [];
      while (i < lines.length && vals.length < expected && !/^[A-Z_]+/.test(lines[i]!)) {
        vals.push(...lines[i]!.split(/\s+/).map(Number));
        i++;
      }
      const target = activeScope === "POINT" ? pointData : cellData;
      target[name] = { name, components: comps, values: vals };
      continue;
    }
    if (line.startsWith("VECTORS ") && activeScope) {
      const name = line.split(/\s+/)[1] ?? "vector";
      const expected = (activeScope === "POINT" ? points.length : cells.length) * 3;
      const vals: number[] = [];
      i++;
      while (i < lines.length && vals.length < expected && !/^[A-Z_]+/.test(lines[i]!)) {
        vals.push(...lines[i]!.split(/\s+/).map(Number));
        i++;
      }
      const target = activeScope === "POINT" ? pointData : cellData;
      target[name] = { name, components: 3, values: vals };
      continue;
    }
    i++;
  }

  return { title, points, cells, cellTypes, pointData, cellData };
}

export function serializeVtkLegacy(mesh: VtkUnstructuredMesh): string {
  const lines: string[] = [
    "# vtk DataFile Version 3.0",
    mesh.title || "ModelScript VTK",
    "ASCII",
    "DATASET UNSTRUCTURED_GRID",
    `POINTS ${mesh.points.length} double`,
  ];
  for (const p of mesh.points) lines.push(`${p[0]} ${p[1]} ${p[2]}`);
  const totalCellInts = mesh.cells.reduce((s, c) => s + 1 + c.length, 0);
  lines.push(`CELLS ${mesh.cells.length} ${totalCellInts}`);
  for (const c of mesh.cells) lines.push(`${c.length} ${c.join(" ")}`);
  lines.push(`CELL_TYPES ${mesh.cellTypes.length}`);
  for (const ct of mesh.cellTypes) lines.push(String(ct));

  const writeFields = (header: string, fields: Record<string, VtkField>) => {
    const entries = Object.values(fields);
    if (entries.length === 0) return;
    lines.push(header);
    for (const f of entries) {
      if (f.components === 3) {
        lines.push(`VECTORS ${f.name} double`);
        for (let k = 0; k + 2 < f.values.length; k += 3) {
          lines.push(`${f.values[k]} ${f.values[k + 1]} ${f.values[k + 2]}`);
        }
      } else {
        lines.push(`SCALARS ${f.name} double ${f.components}`, "LOOKUP_TABLE default");
        for (const v of f.values) lines.push(String(v));
      }
    }
  };
  writeFields(`POINT_DATA ${mesh.points.length}`, mesh.pointData);
  writeFields(`CELL_DATA ${mesh.cells.length}`, mesh.cellData);
  return lines.join("\n") + "\n";
}

export function parseVtuXml(xml: string): VtkUnstructuredMesh {
  const piece = extractXmlElements(xml, "Piece")[0];
  const pointsEl = piece ? extractXmlElements(piece.body, "Points")[0] : undefined;
  const pointArr = pointsEl ? extractXmlElements(pointsEl.body, "DataArray")[0] : undefined;
  const coords = (pointArr?.body ?? "").trim().split(/\s+/).filter(Boolean).map(Number);
  const points: Array<[number, number, number]> = [];
  for (let i = 0; i + 2 < coords.length; i += 3) {
    points.push([coords[i]!, coords[i + 1]!, coords[i + 2]!]);
  }

  const cellsEl = piece ? extractXmlElements(piece.body, "Cells")[0] : undefined;
  let conn: number[] = [];
  let offsets: number[] = [];
  let cellTypes: number[] = [];
  if (cellsEl) {
    for (const da of extractXmlElements(cellsEl.body, "DataArray")) {
      const vals = da.body.trim().split(/\s+/).filter(Boolean).map(Number);
      if (da.attrs["Name"] === "connectivity") conn = vals;
      else if (da.attrs["Name"] === "offsets") offsets = vals;
      else if (da.attrs["Name"] === "types") cellTypes = vals;
    }
  }
  const cells: number[][] = [];
  let prev = 0;
  for (const off of offsets) {
    cells.push(conn.slice(prev, off));
    prev = off;
  }

  const pointData: Record<string, VtkField> = {};
  const pdEl = piece ? extractXmlElements(piece.body, "PointData")[0] : undefined;
  if (pdEl) {
    for (const da of extractXmlElements(pdEl.body, "DataArray")) {
      const name = da.attrs["Name"] ?? "field";
      const comps = Number(da.attrs["NumberOfComponents"] ?? 1);
      const values = da.body.trim().split(/\s+/).filter(Boolean).map(Number);
      pointData[name] = { name, components: comps, values };
    }
  }

  return { title: "VTU Piece", points, cells, cellTypes, pointData, cellData: {} };
}

export interface ExodusDescriptor {
  title: string;
  numDim: number;
  numNodes: number;
  numElements: number;
  blocks: Array<{ id: number; elemType: string; numElems: number; nodesPerElem: number }>;
  sideSets: Array<{ id: number; name?: string; numSides: number }>;
}

export function parseExodusDescriptor(jsonOrHeader: string): ExodusDescriptor {
  return JSON.parse(jsonOrHeader) as ExodusDescriptor;
}

// ── Fluent (.jou), MOOSE (.i HIT), Code_Aster (.comm) ───────────────────

export function parseFluentJournal(source: string): {
  commands: string[];
  turbulenceModel?: string;
  boundaryConditions: Record<string, string>;
  iterations?: number;
} {
  const lines = source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/;.*$/, "").trim())
    .filter(Boolean);
  const boundaryConditions: Record<string, string> = {};
  let turbulenceModel: string | undefined;
  let iterations: number | undefined;

  for (const l of lines) {
    const turb = /define\/models\/viscous\/(\S+)/i.exec(l);
    if (turb) turbulenceModel = turb[1];
    const bc = /define\/boundary-conditions\/(\S+)\s+(\S+)/i.exec(l);
    if (bc) boundaryConditions[bc[2]!] = bc[1]!;
    const it = /solve\/iterate\s+(\d+)/i.exec(l);
    if (it) iterations = Number(it[1]);
  }
  return {
    commands: lines,
    ...(turbulenceModel ? { turbulenceModel } : {}),
    boundaryConditions,
    ...(iterations !== undefined ? { iterations } : {}),
  };
}

export interface MooseHitBlock {
  name: string;
  params: Record<string, string>;
  children: MooseHitBlock[];
}

export function parseMooseHit(source: string): MooseHitBlock[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const roots: MooseHitBlock[] = [];
  const stack: MooseHitBlock[] = [];

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const open = /^\[([^\]]*)\]$/.exec(line);
    if (open) {
      const tag = open[1]!.trim();
      if (tag === ".." || tag === "../" || tag === "") {
        stack.pop();
      } else {
        const name = tag.replace(/^\.\//, "");
        const blk: MooseHitBlock = { name, params: {}, children: [] };
        const parent = stack[stack.length - 1];
        if (parent) parent.children.push(blk);
        else roots.push(blk);
        stack.push(blk);
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && stack.length > 0) {
      const k = line.slice(0, eq).trim();
      const v = line
        .slice(eq + 1)
        .trim()
        .replace(/^['"]|['"]$/g, "");
      stack[stack.length - 1]!.params[k] = v;
    }
  }
  return roots;
}

export function parseCodeAsterComm(source: string): {
  operators: Array<{ variable?: string; operator: string }>;
} {
  const operators: Array<{ variable?: string; operator: string }> = [];
  const re = /(?:([A-Za-z_]\w*)\s*=\s*)?([A-Z][A-Z0-9_]{2,})\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    operators.push({ ...(m[1] ? { variable: m[1] } : {}), operator: m[2]! });
  }
  return { operators };
}

// ── MatML 3.1 & Basquin S-N Fatigue Evaluator ───────────────────────────

export interface MatMlMaterial {
  name: string;
  elasticModulusPa?: number;
  poissonRatio?: number;
  yieldStrengthPa?: number;
  densityKgM3?: number;
  snCurve?: Array<{ cycles: number; stressAmplitudePa: number }>;
}

export function parseMatMl(xml: string): MatMlMaterial[] {
  return extractXmlElements(xml, "Material").map((mEl) => {
    const name = extractFirstElementText(mEl.body, "Name") ?? "Material";
    const mat: MatMlMaterial = { name };
    for (const pEl of extractXmlElements(mEl.body, "PropertyData")) {
      const propId = (pEl.attrs["property"] ?? "").toLowerCase();
      const val = Number(extractFirstElementText(pEl.body, "Data") ?? NaN);
      if (!Number.isFinite(val)) continue;
      if (propId.includes("modulus") || propId === "e") mat.elasticModulusPa = val;
      else if (propId.includes("poisson") || propId === "nu") mat.poissonRatio = val;
      else if (propId.includes("yield")) mat.yieldStrengthPa = val;
      else if (propId.includes("density")) mat.densityKgM3 = val;
    }
    return mat;
  });
}

export function serializeMatMl(materials: readonly MatMlMaterial[]): string {
  const lines = [`<?xml version="1.0" encoding="UTF-8"?>`, `<MatML_Doc>`];
  for (const m of materials) {
    lines.push(`  <Material><BulkDetails><Name>${m.name}</Name>`);
    if (m.elasticModulusPa !== undefined)
      lines.push(`    <PropertyData property="ElasticModulus"><Data>${m.elasticModulusPa}</Data></PropertyData>`);
    if (m.poissonRatio !== undefined)
      lines.push(`    <PropertyData property="PoissonRatio"><Data>${m.poissonRatio}</Data></PropertyData>`);
    if (m.yieldStrengthPa !== undefined)
      lines.push(`    <PropertyData property="YieldStrength"><Data>${m.yieldStrengthPa}</Data></PropertyData>`);
    if (m.densityKgM3 !== undefined)
      lines.push(`    <PropertyData property="Density"><Data>${m.densityKgM3}</Data></PropertyData>`);
    lines.push(`  </BulkDetails></Material>`);
  }
  lines.push(`</MatML_Doc>`);
  return lines.join("\n") + "\n";
}

/**
 * Log-log Basquin S-N fatigue life estimator for a given cyclic stress amplitude.
 */
export function evaluateSnFatigueLife(
  curve: readonly { cycles: number; stressAmplitudePa: number }[],
  stressAmplitudePa: number,
): number {
  if (curve.length < 2) throw new Error("S-N curve requires at least 2 points.");
  const sorted = [...curve].sort((a, b) => a.cycles - b.cycles);
  if (stressAmplitudePa <= sorted[sorted.length - 1]!.stressAmplitudePa) return Infinity;
  if (stressAmplitudePa >= sorted[0]!.stressAmplitudePa) return sorted[0]!.cycles;

  for (let i = 0; i + 1 < sorted.length; i++) {
    const p1 = sorted[i]!;
    const p2 = sorted[i + 1]!;
    if (stressAmplitudePa <= p1.stressAmplitudePa && stressAmplitudePa >= p2.stressAmplitudePa) {
      const logS = Math.log10(stressAmplitudePa);
      const logS1 = Math.log10(p1.stressAmplitudePa);
      const logS2 = Math.log10(p2.stressAmplitudePa);
      const t = (logS - logS1) / (logS2 - logS1);
      const logN = Math.log10(p1.cycles) + t * (Math.log10(p2.cycles) - Math.log10(p1.cycles));
      return Math.pow(10, logN);
    }
  }
  return sorted[sorted.length - 1]!.cycles;
}

// ── glTF 2.0 Exporter ───────────────────────────────────────────────────

export function gmshToGltf2(mesh: GmshMesh): {
  asset: { version: string; generator: string };
  scene: number;
  scenes: Array<{ nodes: number[] }>;
  nodes: Array<{ mesh: number; name: string }>;
  meshes: Array<{ primitives: Array<{ attributes: { POSITION: number }; indices: number }> }>;
  buffers: Array<{ uri: string; byteLength: number }>;
  bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number; target: number }>;
  accessors: Array<{
    bufferView: number;
    componentType: number;
    count: number;
    type: string;
    min?: number[];
    max?: number[];
  }>;
} {
  const tagToIdx = new Map<number, number>();
  const pos = new Float32Array(mesh.nodes.length * 3);
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  mesh.nodes.forEach((n, idx) => {
    tagToIdx.set(n.tag, idx);
    pos[idx * 3] = n.x;
    pos[idx * 3 + 1] = n.y;
    pos[idx * 3 + 2] = n.z;
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    minZ = Math.min(minZ, n.z);
    maxX = Math.max(maxX, n.x);
    maxY = Math.max(maxY, n.y);
    maxZ = Math.max(maxZ, n.z);
  });

  const triIndices: number[] = [];
  for (const el of mesh.elements) {
    if (el.type === 2 && el.nodeTags.length >= 3) {
      triIndices.push(
        tagToIdx.get(el.nodeTags[0]!) ?? 0,
        tagToIdx.get(el.nodeTags[1]!) ?? 0,
        tagToIdx.get(el.nodeTags[2]!) ?? 0,
      );
    } else if (el.type === 3 && el.nodeTags.length >= 4) {
      const i0 = tagToIdx.get(el.nodeTags[0]!) ?? 0;
      const i1 = tagToIdx.get(el.nodeTags[1]!) ?? 0;
      const i2 = tagToIdx.get(el.nodeTags[2]!) ?? 0;
      const i3 = tagToIdx.get(el.nodeTags[3]!) ?? 0;
      triIndices.push(i0, i1, i2, i0, i2, i3);
    }
  }
  const idxArr = new Uint32Array(triIndices);
  const totalBytes = pos.byteLength + idxArr.byteLength;
  const combined = new Uint8Array(totalBytes);
  combined.set(new Uint8Array(pos.buffer), 0);
  combined.set(new Uint8Array(idxArr.buffer), pos.byteLength);
  const b64 = Buffer.from(combined).toString("base64");

  return {
    asset: { version: "2.0", generator: "ModelScript-Exchange" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "GmshMesh" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ uri: `data:application/octet-stream;base64,${b64}`, byteLength: totalBytes }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength, target: 34962 },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: idxArr.byteLength, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: mesh.nodes.length,
        type: "VEC3",
        min: Number.isFinite(minX) ? [minX, minY, minZ] : [0, 0, 0],
        max: Number.isFinite(maxX) ? [maxX, maxY, maxZ] : [0, 0, 0],
      },
      { bufferView: 1, componentType: 5125, count: idxArr.length, type: "SCALAR" },
    ],
  };
}
