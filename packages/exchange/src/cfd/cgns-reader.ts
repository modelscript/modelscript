// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CGNS/SIDS Tree Reader and Bidirectional Gmsh <-> CGNS Converter.
 * Complements `./cgns-exporter.ts` (`exportToCgnsJson`, `validateCgnsTree`, `decodeCgnsDataArray`).
 */

import {
  decodeCgnsDataArray,
  exportToCgnsJson,
  validateCgnsTree,
  type CgnsElementSectionSpec,
  type CgnsElementType,
  type CgnsNode,
  type CgnsValidationResult,
} from "./cgns-exporter.js";
import type { GmshElement, GmshMesh, GmshNode } from "./gmsh.js";

export interface CgnsParsedElementSection {
  name: string;
  elementType: CgnsElementType;
  elementRange: [number, number];
  connectivity: number[];
}

export interface CgnsParsedZone {
  name: string;
  zoneType: "Structured" | "Unstructured";
  vertexDimensions: number[];
  coordinates: {
    x: number[];
    y: number[];
    z?: number[];
  };
  elements: CgnsParsedElementSection[];
  flowSolutions: Record<string, Record<string, number[]>>;
}

export interface CgnsParsedTree {
  baseName: string;
  cellDimension: number;
  physicalDimension: number;
  zones: CgnsParsedZone[];
  validation: CgnsValidationResult;
}

function codeToCgnsElementType(code: number): CgnsElementType {
  switch (code) {
    case 3:
      return "BAR_2";
    case 5:
      return "TRI_3";
    case 7:
      return "QUAD_4";
    case 10:
      return "TETRA_4";
    case 12:
      return "PYRA_5";
    case 14:
      return "PENTA_6";
    case 17:
      return "HEXA_8";
    default:
      return "TRI_3";
  }
}

function cgnsTypeToGmshType(t: CgnsElementType): { code: number; nodesPerElem: number } {
  switch (t) {
    case "BAR_2":
      return { code: 1, nodesPerElem: 2 };
    case "TRI_3":
      return { code: 2, nodesPerElem: 3 };
    case "QUAD_4":
      return { code: 3, nodesPerElem: 4 };
    case "TETRA_4":
      return { code: 4, nodesPerElem: 4 };
    case "HEXA_8":
      return { code: 5, nodesPerElem: 8 };
    case "PENTA_6":
      return { code: 6, nodesPerElem: 6 };
    case "PYRA_5":
      return { code: 7, nodesPerElem: 5 };
  }
}

function gmshTypeToCgnsType(code: number): CgnsElementType | null {
  switch (code) {
    case 1:
      return "BAR_2";
    case 2:
      return "TRI_3";
    case 3:
      return "QUAD_4";
    case 4:
      return "TETRA_4";
    case 5:
      return "HEXA_8";
    case 6:
      return "PENTA_6";
    case 7:
      return "PYRA_5";
    default:
      return null;
  }
}

export function parseCgnsJsonTree(jsonOrNode: string | CgnsNode): CgnsParsedTree {
  const tree: CgnsNode = typeof jsonOrNode === "string" ? (JSON.parse(jsonOrNode) as CgnsNode) : jsonOrNode;
  const validation = validateCgnsTree(tree);
  const baseNode = tree.children.find((c) => c.label === "CGNSBase_t");
  if (!baseNode) {
    throw new Error("CGNS tree does not contain a CGNSBase_t node.");
  }
  const dims = Array.isArray(baseNode.data) ? baseNode.data : [3, 3];
  const cellDimension = Number(dims[0] ?? 3);
  const physicalDimension = Number(dims[1] ?? 3);

  const zones: CgnsParsedZone[] = [];
  for (const zNode of baseNode.children.filter((c) => c.label === "Zone_t")) {
    const zTypeNode = zNode.children.find((c) => c.label === "ZoneType_t");
    const zoneType = zTypeNode?.data === "Structured" ? "Structured" : "Unstructured";
    const vertexDimensions = Array.isArray(zNode.data) ? zNode.data.map(Number) : [];

    const coordNode = zNode.children.find((c) => c.label === "GridCoordinates_t");
    const readArr = (parent: CgnsNode | undefined, name: string): number[] => {
      const arrNode = parent?.children.find((c) => c.name === name && c.label === "DataArray_t");
      if (!arrNode) return [];
      const decoded = decodeCgnsDataArray(arrNode);
      return decoded ? Array.from(decoded) : [];
    };

    const x = readArr(coordNode, "CoordinateX");
    const y = readArr(coordNode, "CoordinateY");
    const z = readArr(coordNode, "CoordinateZ");

    const elements: CgnsParsedElementSection[] = [];
    for (const elNode of zNode.children.filter((c) => c.label === "Elements_t")) {
      const typeCode = Array.isArray(elNode.data) ? Number(elNode.data[0] ?? 5) : 5;
      const rangeNode = elNode.children.find((c) => c.label === "IndexRange_t");
      const rangeArr = Array.isArray(rangeNode?.data) ? rangeNode.data.map(Number) : [1, 0];
      const conn = readArr(elNode, "ElementConnectivity");
      elements.push({
        name: elNode.name,
        elementType: codeToCgnsElementType(typeCode),
        elementRange: [rangeArr[0] ?? 1, rangeArr[1] ?? 0],
        connectivity: conn,
      });
    }

    const flowSolutions: Record<string, Record<string, number[]>> = {};
    for (const fsNode of zNode.children.filter((c) => c.label === "FlowSolution_t")) {
      const fields: Record<string, number[]> = {};
      for (const ch of fsNode.children.filter((c) => c.label === "DataArray_t")) {
        const decoded = decodeCgnsDataArray(ch);
        if (decoded) fields[ch.name] = Array.from(decoded);
      }
      flowSolutions[fsNode.name] = fields;
    }

    zones.push({
      name: zNode.name,
      zoneType,
      vertexDimensions,
      coordinates: z.length > 0 ? { x, y, z } : { x, y },
      elements,
      flowSolutions,
    });
  }

  return { baseName: baseNode.name, cellDimension, physicalDimension, zones, validation };
}

export function gmshToCgns(mesh: GmshMesh, opts?: { baseName?: string; zoneName?: string }): CgnsNode {
  const nodeTagTo1Based = new Map<number, number>();
  const x = new Float64Array(mesh.nodes.length);
  const y = new Float64Array(mesh.nodes.length);
  const z = new Float64Array(mesh.nodes.length);

  mesh.nodes.forEach((n, idx) => {
    nodeTagTo1Based.set(n.tag, idx + 1);
    x[idx] = n.x;
    y[idx] = n.y;
    z[idx] = n.z;
  });

  // Group elements by CGNS element type
  const grouped = new Map<CgnsElementType, GmshElement[]>();
  for (const el of mesh.elements) {
    const cgType = gmshTypeToCgnsType(el.type);
    if (!cgType) continue;
    const list = grouped.get(cgType) ?? [];
    list.push(el);
    grouped.set(cgType, list);
  }

  const sections: CgnsElementSectionSpec[] = [];
  let cursor = 1;
  let maxCellDim: 1 | 2 | 3 = 2;
  for (const [elType, elems] of grouped) {
    if (elType === "TETRA_4" || elType === "HEXA_8" || elType === "PENTA_6" || elType === "PYRA_5") {
      maxCellDim = 3;
    }
    const conn: number[] = [];
    for (const el of elems) {
      for (const nt of el.nodeTags) conn.push(nodeTagTo1Based.get(nt) ?? nt);
    }
    sections.push({
      name: `Section_${elType}`,
      elementType: elType,
      elementRange: [cursor, cursor + elems.length - 1],
      connectivity: conn,
    });
    cursor += elems.length;
  }

  const totalElems = cursor - 1;
  return exportToCgnsJson({
    baseName: opts?.baseName ?? "GmshBase",
    cellDimension: maxCellDim,
    physicalDimension: 3,
    encoding: "inline",
    zones: [
      {
        name: opts?.zoneName ?? "GmshZone",
        zoneType: "Unstructured",
        vertexDimensions: [mesh.nodes.length, totalElems, 0],
        coordinates: { x, y, z },
        elements: sections,
      },
    ],
  });
}

export function cgnsToGmsh(tree: CgnsNode): GmshMesh {
  const parsed = parseCgnsJsonTree(tree);
  const zone = parsed.zones[0];
  if (!zone) {
    return { version: "4.1", physicalNames: [], nodes: [], elements: [] };
  }

  const nodes: GmshNode[] = zone.coordinates.x.map((xv, i) => ({
    tag: i + 1,
    x: xv,
    y: zone.coordinates.y[i] ?? 0,
    z: zone.coordinates.z?.[i] ?? 0,
  }));

  const elements: GmshElement[] = [];
  let nextTag = 1;
  zone.elements.forEach((sec, secIdx) => {
    const { code, nodesPerElem } = cgnsTypeToGmshType(sec.elementType);
    for (let i = 0; i + nodesPerElem <= sec.connectivity.length; i += nodesPerElem) {
      elements.push({
        tag: nextTag++,
        type: code,
        physicalTag: secIdx + 1,
        entityTag: secIdx + 1,
        nodeTags: sec.connectivity.slice(i, i + nodesPerElem),
      });
    }
  });

  return { version: "4.1", physicalNames: [], nodes, elements };
}
