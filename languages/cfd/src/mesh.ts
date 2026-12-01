// SPDX-License-Identifier: AGPL-3.0-or-later

export interface CfdGeometryPart {
  name: string;
  positions: number[];
  indices: number[];
  normals?: number[] | undefined;
  color?: [number, number, number, number] | string | undefined;
}

export interface CfdGeometryPayload {
  positions: number[];
  indices: number[];
  normals?: number[] | undefined;
  sourceFile?: string | undefined;
  parts?: CfdGeometryPart[] | undefined;
}

/**
 * Normalizes CFD 3D geometry coordinates to fit within a canonical bounding box span.
 */
export function normalizeCfdGeometry(raw: CfdGeometryPayload, targetSpan = 0.65): CfdGeometryPayload {
  const { positions, indices, normals, sourceFile, parts } = raw;
  if (positions.length < 3) return raw;

  let minX = Infinity,
    maxX = -Infinity;
  let minY = Infinity,
    maxY = -Infinity;
  let minZ = Infinity,
    maxZ = -Infinity;

  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  const cz = 0.5 * (minZ + maxZ);
  const maxSpan = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
  const scale = maxSpan > 1e-6 ? targetSpan / maxSpan : 1.0;

  const normPositions = new Array<number>(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    normPositions[i] = (positions[i]! - cx) * scale;
    normPositions[i + 1] = (positions[i + 1]! - cy) * scale;
    normPositions[i + 2] = (positions[i + 2]! - cz) * scale;
  }

  const normParts = parts?.map((part) => {
    const pPos = new Array<number>(part.positions.length);
    for (let i = 0; i < part.positions.length; i += 3) {
      pPos[i] = (part.positions[i]! - cx) * scale;
      pPos[i + 1] = (part.positions[i + 1]! - cy) * scale;
      pPos[i + 2] = (part.positions[i + 2]! - cz) * scale;
    }
    return {
      ...part,
      positions: pPos,
    };
  });

  return {
    positions: normPositions,
    indices,
    normals,
    sourceFile,
    parts: normParts,
  };
}

/**
 * Converts a normalized or raw CFD 3D geometry payload into an LbmVoxelizer-compatible
 * triangle mesh obstacle positioned inside normalized [0, 1]^3 lattice domain coordinates.
 */
export function meshPayloadToLbmObstacle(
  raw: CfdGeometryPayload,
  options?: { center?: [number, number, number] | undefined; targetSpan?: number | undefined },
): { vertices: Float32Array; indices: Uint32Array; inPhysicalUnits: false } {
  const targetSpan = options?.targetSpan ?? 0.35;
  const center = options?.center ?? [0.35, 0.5, 0.5];
  const norm = normalizeCfdGeometry(raw, targetSpan);
  const vertices = new Float32Array(norm.positions.length);
  for (let i = 0; i < norm.positions.length; i += 3) {
    vertices[i] = norm.positions[i]! + center[0];
    vertices[i + 1] = norm.positions[i + 1]! + center[1];
    vertices[i + 2] = norm.positions[i + 2]! + center[2];
  }
  return {
    vertices,
    indices: new Uint32Array(norm.indices),
    inPhysicalUnits: false,
  };
}

function stripSu2Comment(raw: string): string {
  const commentIdx = raw.indexOf("%");
  return (commentIdx >= 0 ? raw.slice(0, commentIdx) : raw).trim();
}

function parseSu2Directive(line: string): [string, string] | null {
  const match = /^([A-Z_]+)\s*=\s*(.*)$/.exec(line);
  return match ? [match[1]!, match[2]!.trim()] : null;
}

function detectSu2Dimension(lines: string[]): 2 | 3 {
  for (const raw of lines) {
    const line = stripSu2Comment(raw);
    if (!line) continue;
    const directive = parseSu2Directive(line);
    if (directive?.[0] === "NDIME") {
      const dim = parseInt(directive[1], 10);
      if (dim === 2 || dim === 3) return dim;
      break;
    }
  }
  return 3;
}

function isWallLikeMarker(tag: string, preferredTags: Set<string>): boolean {
  const lower = tag.toLowerCase();
  return (
    preferredTags.has(lower) ||
    lower.includes("wall") ||
    lower.includes("body") ||
    lower.includes("airfoil") ||
    lower.includes("wing") ||
    lower.includes("drone") ||
    lower.includes("blade")
  );
}

function selectMarkerElements(markers: Map<string, number[]>, wallMarkers: string[]): number[] {
  const preferredTags = new Set(wallMarkers.map((w) => w.toLowerCase()));
  const selected: number[] = [];
  for (const [tag, elems] of markers.entries()) {
    if (isWallLikeMarker(tag, preferredTags)) {
      selected.push(...elems);
    }
  }
  if (selected.length === 0) {
    for (const elems of markers.values()) {
      selected.push(...elems);
    }
  }
  return selected;
}

function extrudeBoundarySegments(
  positions: number[],
  segmentIndices: number[],
): { positions: number[]; indices: number[]; edgeIndices: number[] } | null {
  const totalVerts = Math.floor(positions.length / 3);
  const usedMap = new Map<number, number>();
  const basePts: number[] = [];
  const validSegments: [number, number][] = [];

  const intern = (origIdx: number): number => {
    let idx = usedMap.get(origIdx);
    if (idx === undefined) {
      idx = basePts.length / 3;
      usedMap.set(origIdx, idx);
      basePts.push(positions[origIdx * 3]!, positions[origIdx * 3 + 1]!, positions[origIdx * 3 + 2]!);
    }
    return idx;
  };

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i + 1 < segmentIndices.length; i += 2) {
    const a = segmentIndices[i]!;
    const b = segmentIndices[i + 1]!;
    if (a < 0 || a >= totalVerts || b < 0 || b >= totalVerts) continue;
    const na = intern(a);
    const nb = intern(b);
    validSegments.push([na, nb]);
    for (const vi of [na, nb]) {
      const x = basePts[vi * 3]!;
      const y = basePts[vi * 3 + 1]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (validSegments.length === 0 || basePts.length < 6) return null;

  const span = Math.max(maxX - minX, maxY - minY);
  const halfDepth = 0.5 * Math.max(1e-3, span * 0.1);
  const n = basePts.length / 3;
  const outPositions = new Array<number>(n * 6);
  for (let v = 0; v < n; v++) {
    const x = basePts[v * 3]!;
    const y = basePts[v * 3 + 1]!;
    const z = basePts[v * 3 + 2]!;
    outPositions[v * 3] = x;
    outPositions[v * 3 + 1] = y;
    outPositions[v * 3 + 2] = z - halfDepth;
    outPositions[(n + v) * 3] = x;
    outPositions[(n + v) * 3 + 1] = y;
    outPositions[(n + v) * 3 + 2] = z + halfDepth;
  }

  const outIndices: number[] = [];
  const outEdges: number[] = [];
  for (const [a, b] of validSegments) {
    const a1 = n + a;
    const b1 = n + b;
    outIndices.push(a, b, b1, a, b1, a1);
    outEdges.push(a, b, a1, b1);
  }

  return { positions: outPositions, indices: outIndices, edgeIndices: outEdges };
}

function finiteOrZero(raw: string): number {
  const val = parseFloat(raw);
  return Number.isFinite(val) ? val : 0;
}

/**
 * Extracts surface triangle meshes from an SU2 ASCII mesh deck (.su2).
 * Supports both 3D meshes (MARKER_TAG triangles/quads or volume tet boundary faces)
 * and 2D NDIME=2 meshes (2D x/y points, vtkType=5/9 domain triangles/quads, and vtkType=3 boundary markers).
 */
export function parseSu2MeshSurface(
  su2Text: string,
  wallMarkers: string[] = [],
): { positions: number[]; indices: number[]; edgeIndices?: number[] } | null {
  const lines = su2Text.split(/\r?\n/);
  const ndime = detectSu2Dimension(lines);
  const positions: number[] = [];
  const allMarkerTris = new Map<string, number[]>();
  const allMarkerEdges = new Map<string, number[]>();
  const elemTris: number[] = [];
  const volTetIndices: number[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = stripSu2Comment(lines[i]!);
    const directive = parseSu2Directive(line);
    if (!directive) {
      i++;
      continue;
    }
    const [keyword, value] = directive;

    if (keyword === "NPOIN") {
      const npoin = parseInt(value, 10);
      i++;
      for (let p = 0; p < npoin && i < lines.length; i++) {
        const ptLine = stripSu2Comment(lines[i]!);
        if (!ptLine) continue;
        const cols = ptLine.split(/\s+/);
        if (ndime === 2) {
          if (cols.length >= 2) {
            positions.push(finiteOrZero(cols[0]!), finiteOrZero(cols[1]!), 0);
            p++;
          }
        } else if (cols.length >= 3) {
          positions.push(finiteOrZero(cols[0]!), finiteOrZero(cols[1]!), finiteOrZero(cols[2]!));
          p++;
        } else if (cols.length === 2) {
          positions.push(finiteOrZero(cols[0]!), finiteOrZero(cols[1]!), 0);
          p++;
        }
      }
      continue;
    }

    if (keyword === "NELEM") {
      const nelem = parseInt(value, 10);
      i++;
      for (let e = 0; e < nelem && i < lines.length; i++) {
        const elLine = stripSu2Comment(lines[i]!);
        if (!elLine) continue;
        const cols = elLine.split(/\s+/);
        const vtkType = parseInt(cols[0]!, 10);
        if (vtkType === 5 && cols.length >= 4) {
          const n0 = parseInt(cols[1]!, 10);
          const n1 = parseInt(cols[2]!, 10);
          const n2 = parseInt(cols[3]!, 10);
          if (Number.isInteger(n0) && Number.isInteger(n1) && Number.isInteger(n2)) {
            elemTris.push(n0, n1, n2);
          }
        } else if (vtkType === 9 && cols.length >= 5) {
          const n0 = parseInt(cols[1]!, 10);
          const n1 = parseInt(cols[2]!, 10);
          const n2 = parseInt(cols[3]!, 10);
          const n3 = parseInt(cols[4]!, 10);
          if (Number.isInteger(n0) && Number.isInteger(n1) && Number.isInteger(n2) && Number.isInteger(n3)) {
            elemTris.push(n0, n1, n2, n0, n2, n3);
          }
        } else if ((vtkType === 10 || vtkType === 24) && cols.length >= 5) {
          volTetIndices.push(
            parseInt(cols[1]!, 10),
            parseInt(cols[2]!, 10),
            parseInt(cols[3]!, 10),
            parseInt(cols[4]!, 10),
          );
        }
        e++;
      }
      continue;
    }

    if (keyword === "MARKER_TAG") {
      const tag = value;
      i++;
      let markerElemsCount: number | null = null;
      while (i < lines.length) {
        const mHeader = stripSu2Comment(lines[i]!);
        const mDirective = parseSu2Directive(mHeader);
        if (mDirective?.[0] === "MARKER_ELEMS") {
          markerElemsCount = parseInt(mDirective[1], 10);
          i++;
          break;
        }
        i++;
      }
      if (markerElemsCount !== null) {
        const tris: number[] = allMarkerTris.get(tag) ?? [];
        const edges: number[] = allMarkerEdges.get(tag) ?? [];
        for (let m = 0; m < markerElemsCount && i < lines.length; i++) {
          const mLine = stripSu2Comment(lines[i]!);
          if (!mLine) continue;
          const cols = mLine.split(/\s+/);
          const vtkType = parseInt(cols[0]!, 10);
          if (vtkType === 3 && cols.length >= 3) {
            const n0 = parseInt(cols[1]!, 10);
            const n1 = parseInt(cols[2]!, 10);
            if (Number.isInteger(n0) && Number.isInteger(n1)) {
              edges.push(n0, n1);
            }
          } else if (vtkType === 5 && cols.length >= 4) {
            const n0 = parseInt(cols[1]!, 10);
            const n1 = parseInt(cols[2]!, 10);
            const n2 = parseInt(cols[3]!, 10);
            if (Number.isInteger(n0) && Number.isInteger(n1) && Number.isInteger(n2)) {
              tris.push(n0, n1, n2);
            }
          } else if (vtkType === 9 && cols.length >= 5) {
            const n0 = parseInt(cols[1]!, 10);
            const n1 = parseInt(cols[2]!, 10);
            const n2 = parseInt(cols[3]!, 10);
            const n3 = parseInt(cols[4]!, 10);
            if (Number.isInteger(n0) && Number.isInteger(n1) && Number.isInteger(n2) && Number.isInteger(n3)) {
              tris.push(n0, n1, n2, n0, n2, n3);
            }
          }
          m++;
        }
        if (tris.length > 0) allMarkerTris.set(tag, tris);
        if (edges.length > 0) allMarkerEdges.set(tag, edges);
        continue;
      }
    }
    i++;
  }

  if (positions.length < 6) return null;

  // 1. Prefer wall surface markers (3D MARKER_TAG triangles/quads)
  const selectedIndices = selectMarkerElements(allMarkerTris, wallMarkers);

  // 2. For 2D meshes (or surface-only NELEM= decks), use 2D triangles/quads from NELEM=
  if (selectedIndices.length === 0 && (ndime === 2 || volTetIndices.length === 0) && elemTris.length >= 3) {
    selectedIndices.push(...elemTris);
  }

  // 3. Fallback to boundary faces of 3D volume tetrahedra
  if (selectedIndices.length === 0 && volTetIndices.length >= 4) {
    const faceMap = new Map<string, { count: number; tri: [number, number, number] }>();
    for (let e = 0; e < volTetIndices.length; e += 4) {
      const n0 = volTetIndices[e]!;
      const n1 = volTetIndices[e + 1]!;
      const n2 = volTetIndices[e + 2]!;
      const n3 = volTetIndices[e + 3]!;
      const faces: [number, number, number][] = [
        [n0, n2, n1],
        [n0, n1, n3],
        [n1, n2, n3],
        [n0, n3, n2],
      ];
      for (const f of faces) {
        const key = [...f].sort((a, b) => a - b).join("_");
        const entry = faceMap.get(key);
        if (entry) entry.count++;
        else faceMap.set(key, { count: 1, tri: f });
      }
    }
    for (const { count, tri } of faceMap.values()) {
      if (count === 1) selectedIndices.push(tri[0], tri[1], tri[2]);
    }
  }

  const selectedEdges = selectMarkerElements(allMarkerEdges, wallMarkers);

  // 4. Fallback for 2D boundary-only meshes that contain vtkType=3 MARKER_TAG segments without NELEM triangles
  if (selectedIndices.length < 3 && selectedEdges.length >= 2) {
    return extrudeBoundarySegments(positions, selectedEdges);
  }

  if (selectedIndices.length < 3 || positions.length < 9) return null;

  // Compact to only referenced surface vertices so CFD field sampling only operates on surface nodes
  const usedMap = new Map<number, number>();
  const compactPositions: number[] = [];
  const compactIndices: number[] = [];
  const totalVerts = Math.floor(positions.length / 3);

  const internVert = (origIdx: number): number => {
    let newIdx = usedMap.get(origIdx);
    if (newIdx === undefined) {
      newIdx = compactPositions.length / 3;
      usedMap.set(origIdx, newIdx);
      compactPositions.push(positions[origIdx * 3]!, positions[origIdx * 3 + 1]!, positions[origIdx * 3 + 2]!);
    }
    return newIdx;
  };

  for (let idx = 0; idx + 2 < selectedIndices.length; idx += 3) {
    const i0 = selectedIndices[idx]!;
    const i1 = selectedIndices[idx + 1]!;
    const i2 = selectedIndices[idx + 2]!;
    if (i0 < 0 || i0 >= totalVerts || i1 < 0 || i1 >= totalVerts || i2 < 0 || i2 >= totalVerts) {
      continue;
    }
    compactIndices.push(internVert(i0), internVert(i1), internVert(i2));
  }

  if (compactPositions.length < 9 || compactIndices.length < 3) return null;

  const compactEdgeIndices: number[] = [];
  for (let idx = 0; idx + 1 < selectedEdges.length; idx += 2) {
    const e0 = selectedEdges[idx]!;
    const e1 = selectedEdges[idx + 1]!;
    if (e0 < 0 || e0 >= totalVerts || e1 < 0 || e1 >= totalVerts) continue;
    compactEdgeIndices.push(internVert(e0), internVert(e1));
  }

  return compactEdgeIndices.length >= 2
    ? { positions: compactPositions, indices: compactIndices, edgeIndices: compactEdgeIndices }
    : { positions: compactPositions, indices: compactIndices };
}
