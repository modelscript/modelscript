// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Surgical Bidirectional Diagram & FlexTable Writeback.
 *
 * Uses `@modelscript/dsl` `TableArena` + `applyWritebackEdits` to perform
 * minimal character-offset edits on `.inp` source text for node moves,
 * component drops, pipe connections, deletions, and cell property updates.
 */

import { applyWritebackEdits, type WritebackEdit } from "@modelscript/dsl";
import { parseInpToArena } from "../parser/epanet-schema.js";

function detectEol(source: string): string {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

export function nextUniqueEpanetId(source: string, prefix: string): string {
  const arena = parseInpToArena(source);
  const used = new Set<string>();
  for (const slab of arena.slabs.values()) {
    const idCol = slab.strCols.get("id");
    if (!idCol) continue;
    for (const id of idCol) {
      if (id) used.add(id.toLowerCase());
    }
  }
  let n = used.size + 1;
  while (used.has(`${prefix}${n}`.toLowerCase())) {
    n++;
  }
  return `${prefix}${n}`;
}

function insertLineInSection(source: string, sectionName: string, lineText: string): string {
  const eol = detectEol(source);
  const arena = parseInpToArena(source);
  const slab = arena.slabs.get(sectionName.toUpperCase());
  if (slab) {
    const insertRow = slab.endRow;
    let insertOff = insertRow + 1 < arena.lineStarts.length ? arena.lineStarts[insertRow + 1]! - 1 : source.length;
    if (insertOff > 0 && source[insertOff - 1] === "\r") {
      insertOff -= 1;
    }
    return applyWritebackEdits(source, [
      { startOffset: insertOff, endOffset: insertOff, newText: `${eol}${lineText}` },
    ]);
  }
  const sep = source.endsWith("\n") ? eol : `${eol}${eol}`;
  return `${source}${sep}[${sectionName.toUpperCase()}]${eol}${lineText}${eol}`;
}

export function updateEpanetTableCell(
  source: string,
  sectionName: string,
  rowIndex: number,
  columnName: string,
  newValue: string,
): string {
  const arena = parseInpToArena(source);
  const slab = arena.slabs.get(sectionName.toUpperCase());
  if (!slab || rowIndex < 0 || rowIndex >= slab.rowCount) return source;
  const span = slab.fieldRanges[rowIndex]?.[columnName];
  if (span) {
    const edit: WritebackEdit = {
      startOffset: span.startOffset,
      endOffset: span.endOffset,
      newText: newValue,
    };
    return applyWritebackEdits(source, [edit]);
  }
  const rowStart = slab.rowStartOffsets[rowIndex]!;
  const rowEnd = slab.rowEndOffsets[rowIndex]!;
  const rawRow = source.slice(rowStart, rowEnd);
  const semiIdx = rawRow.indexOf(";");
  if (semiIdx !== -1) {
    let codeEnd = rowStart + semiIdx;
    while (codeEnd > rowStart && (source[codeEnd - 1] === " " || source[codeEnd - 1] === "\t")) {
      codeEnd--;
    }
    return applyWritebackEdits(source, [{ startOffset: codeEnd, endOffset: codeEnd, newText: ` ${newValue}` }]);
  }
  return applyWritebackEdits(source, [{ startOffset: rowEnd, endOffset: rowEnd, newText: ` ${newValue}` }]);
}

export function moveEpanetNode(source: string, nodeId: string, x: number, y: number): string {
  const arena = parseInpToArena(source);
  const cSlab = arena.slabs.get("COORDINATES");
  const xStr = x.toFixed(2);
  const yStr = y.toFixed(2);
  if (cSlab) {
    const ids = cSlab.strCols.get("nodeId") ?? [];
    const idx = ids.findIndex((id) => id.toLowerCase() === nodeId.toLowerCase());
    if (idx >= 0) {
      const xSpan = cSlab.fieldRanges[idx]?.["x"];
      const ySpan = cSlab.fieldRanges[idx]?.["y"];
      const edits: WritebackEdit[] = [];
      if (xSpan) edits.push({ startOffset: xSpan.startOffset, endOffset: xSpan.endOffset, newText: xStr });
      if (ySpan) edits.push({ startOffset: ySpan.startOffset, endOffset: ySpan.endOffset, newText: yStr });
      if (edits.length > 0) return applyWritebackEdits(source, edits);
    }
  }
  return insertLineInSection(source, "COORDINATES", `${nodeId.padEnd(16, " ")} ${xStr.padEnd(11, " ")} ${yStr}`);
}

export function addEpanetNode(
  source: string,
  section: "JUNCTIONS" | "RESERVOIRS" | "TANKS",
  id: string,
  x: number,
  y: number,
  params?: Record<string, string | number>,
): string {
  let rowLine = "";
  if (section === "JUNCTIONS") {
    const elev = Number(params?.["elevation"] ?? 20.0).toFixed(2);
    const dem = Number(params?.["demand"] ?? 0.0).toFixed(2);
    rowLine = `${id.padEnd(16, " ")} ${elev.padEnd(11, " ")} ${dem}`;
  } else if (section === "RESERVOIRS") {
    const head = Number(params?.["totalHead"] ?? 100.0).toFixed(2);
    rowLine = `${id.padEnd(16, " ")} ${head}`;
  } else {
    const elev = Number(params?.["elevation"] ?? 50.0).toFixed(2);
    const init = Number(params?.["initLevel"] ?? 5.0).toFixed(2);
    const min = Number(params?.["minLevel"] ?? 1.0).toFixed(2);
    const max = Number(params?.["maxLevel"] ?? 10.0).toFixed(2);
    const diam = Number(params?.["diameter"] ?? 15.0).toFixed(2);
    rowLine = `${id.padEnd(16, " ")} ${elev.padEnd(11, " ")} ${init.padEnd(11, " ")} ${min.padEnd(11, " ")} ${max.padEnd(11, " ")} ${diam}`;
  }
  const withNode = insertLineInSection(source, section, rowLine);
  return moveEpanetNode(withNode, id, x, y);
}

export function connectEpanetLink(
  source: string,
  section: "PIPES" | "PUMPS" | "VALVES",
  id: string,
  node1: string,
  node2: string,
  params?: Record<string, string | number>,
): string {
  let rowLine = "";
  if (section === "PIPES") {
    const len = Number(params?.["length"] ?? 300.0).toFixed(1);
    const diam = Number(params?.["diameter"] ?? 200.0).toFixed(1);
    const rough = Number(params?.["roughness"] ?? 120.0).toFixed(1);
    const minor = Number(params?.["minorLoss"] ?? 0.0).toFixed(2);
    const status = String(params?.["status"] ?? "OPEN");
    rowLine = `${id.padEnd(16, " ")} ${node1.padEnd(16, " ")} ${node2.padEnd(16, " ")} ${len.padEnd(11, " ")} ${diam.padEnd(11, " ")} ${rough.padEnd(11, " ")} ${minor.padEnd(11, " ")} ${status}`;
  } else if (section === "PUMPS") {
    const power = Number(params?.["power"] ?? 25.0).toFixed(2);
    rowLine = `${id.padEnd(16, " ")} ${node1.padEnd(16, " ")} ${node2.padEnd(16, " ")} POWER ${power}`;
  } else {
    const diam = Number(params?.["diameter"] ?? 200.0).toFixed(1);
    const vType = String(params?.["type"] ?? "PRV");
    const setting = Number(params?.["setting"] ?? 40.0).toFixed(2);
    const minor = Number(params?.["minorLoss"] ?? 0.0).toFixed(2);
    rowLine = `${id.padEnd(16, " ")} ${node1.padEnd(16, " ")} ${node2.padEnd(16, " ")} ${diam.padEnd(11, " ")} ${vType.padEnd(6, " ")} ${setting.padEnd(11, " ")} ${minor}`;
  }
  return insertLineInSection(source, section, rowLine);
}

export function deleteEpanetElement(source: string, elementId: string): string {
  const arena = parseInpToArena(source);
  const targetLower = elementId.toLowerCase();
  const linesToRemove = new Set<number>();

  for (const slab of arena.slabs.values()) {
    const idCol = slab.strCols.get("id") ?? slab.strCols.get("nodeId") ?? slab.strCols.get("linkId");
    const n1Col = slab.strCols.get("node1");
    const n2Col = slab.strCols.get("node2");
    for (let i = 0; i < slab.rowCount; i++) {
      const id = idCol?.[i]?.toLowerCase();
      const n1 = n1Col?.[i]?.toLowerCase();
      const n2 = n2Col?.[i]?.toLowerCase();
      if (id === targetLower || n1 === targetLower || n2 === targetLower) {
        linesToRemove.add(slab.rowLines[i]!);
      }
    }
  }

  if (linesToRemove.size === 0) return source;
  const edits: WritebackEdit[] = [];
  for (const row of linesToRemove) {
    const startOffset = arena.lineStarts[row]!;
    const endOffset = row + 1 < arena.lineStarts.length ? arena.lineStarts[row + 1]! : source.length;
    edits.push({ startOffset, endOffset, newText: "" });
  }
  return applyWritebackEdits(source, edits);
}

/**
 * Ramer-Douglas-Peucker polyline simplification for freehand-drawn EPANET pipes.
 */
export function simplifyPolylineRdp(
  points: ReadonlyArray<{ x: number; y: number }>,
  epsilon = 6.0,
): Array<{ x: number; y: number }> {
  if (points.length <= 2) return points.map((p) => ({ ...p }));
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const dx = last.x - first.x;
  const dy = last.y - first.y;
  const lenSq = dx * dx + dy * dy;

  let maxDist = 0;
  let maxIdx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    let dist: number;
    if (lenSq < 1e-12) {
      dist = Math.hypot(p.x - first.x, p.y - first.y);
    } else {
      const t = Math.max(0, Math.min(1, ((p.x - first.x) * dx + (p.y - first.y) * dy) / lenSq));
      dist = Math.hypot(p.x - (first.x + t * dx), p.y - (first.y + t * dy));
    }
    if (dist > maxDist) {
      maxDist = dist;
      maxIdx = i;
    }
  }

  if (maxDist > epsilon) {
    const left = simplifyPolylineRdp(points.slice(0, maxIdx + 1), epsilon);
    const right = simplifyPolylineRdp(points.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [{ ...first }, { ...last }];
}

/**
 * Replaces or inserts `[VERTICES]` rows for `linkId`.
 */
export function setEpanetLinkVertices(
  source: string,
  linkId: string,
  vertices: ReadonlyArray<{ x: number; y: number }>,
): string {
  const arena = parseInpToArena(source);
  const vSlab = arena.slabs.get("VERTICES");
  const targetLower = linkId.toLowerCase();
  let updated = source;

  if (vSlab) {
    const idCol = vSlab.strCols.get("linkId") ?? [];
    const edits: WritebackEdit[] = [];
    for (let i = 0; i < vSlab.rowCount; i++) {
      if (idCol[i]?.toLowerCase() === targetLower) {
        const row = vSlab.rowLines[i]!;
        const startOffset = arena.lineStarts[row]!;
        const endOffset = row + 1 < arena.lineStarts.length ? arena.lineStarts[row + 1]! : source.length;
        edits.push({ startOffset, endOffset, newText: "" });
      }
    }
    if (edits.length > 0) updated = applyWritebackEdits(updated, edits);
  }

  for (const pt of vertices) {
    const rowLine = `${linkId.padEnd(16, " ")} ${pt.x.toFixed(2).padEnd(11, " ")} ${pt.y.toFixed(2)}`;
    updated = insertLineInSection(updated, "VERTICES", rowLine);
  }
  return updated;
}

/**
 * Adds a freehand-drawn polyline pipe: snaps endpoints to existing nodes within `snapTolerance`,
 * creates junctions for free endpoints, simplifies intermediate vertices via RDP,
 * computes total polyline length, and writes `[JUNCTIONS]`, `[COORDINATES]`, `[PIPES]`, and `[VERTICES]`.
 */
export function addFreehandEpanetPipe(
  source: string,
  rawPoints: ReadonlyArray<{ x: number; y: number }>,
  options?: { snapTolerance?: number | undefined; rdpEpsilon?: number | undefined; diameterMm?: number | undefined },
): string {
  if (rawPoints.length < 2) return source;
  const simplified = simplifyPolylineRdp(rawPoints, options?.rdpEpsilon ?? 5.0);
  const snapTol = options?.snapTolerance ?? 25.0;

  const arena = parseInpToArena(source);
  const cSlab = arena.slabs.get("COORDINATES");
  const existingNodes: Array<{ id: string; x: number; y: number }> = [];
  if (cSlab) {
    const ids = cSlab.strCols.get("nodeId") ?? [];
    const xs = cSlab.f64Cols.get("x")!;
    const ys = cSlab.f64Cols.get("y")!;
    for (let i = 0; i < cSlab.rowCount; i++) {
      if (ids[i]) existingNodes.push({ id: ids[i]!, x: xs[i]!, y: ys[i]! });
    }
  }

  const findSnap = (pt: { x: number; y: number }): string | null => {
    let bestId: string | null = null;
    let bestD = snapTol;
    for (const n of existingNodes) {
      const d = Math.hypot(n.x - pt.x, n.y - pt.y);
      if (d <= bestD) {
        bestD = d;
        bestId = n.id;
      }
    }
    return bestId;
  };

  let working = source;
  const startPt = simplified[0]!;
  const endPt = simplified[simplified.length - 1]!;

  let node1 = findSnap(startPt);
  if (!node1) {
    node1 = nextUniqueEpanetId(working, "J");
    working = addEpanetNode(working, "JUNCTIONS", node1, startPt.x, startPt.y);
  }

  let node2 = findSnap(endPt);
  if (!node2 || node2 === node1) {
    node2 = nextUniqueEpanetId(working, "J");
    working = addEpanetNode(working, "JUNCTIONS", node2, endPt.x, endPt.y);
  }

  let totalLength = 0;
  for (let i = 0; i < simplified.length - 1; i++) {
    const a = simplified[i]!;
    const b = simplified[i + 1]!;
    totalLength += Math.hypot(b.x - a.x, b.y - a.y);
  }
  totalLength = Math.max(10.0, totalLength);

  const pipeId = nextUniqueEpanetId(working, "P");
  working = connectEpanetLink(working, "PIPES", pipeId, node1, node2, {
    length: totalLength,
    diameter: options?.diameterMm ?? 200.0,
  });

  const innerVertices = simplified.slice(1, -1);
  if (innerVertices.length > 0) {
    working = setEpanetLinkVertices(working, pipeId, innerVertices);
  }
  return working;
}
