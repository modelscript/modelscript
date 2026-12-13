// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/swmm — Surgical Line/Section Writeback Helpers for Bidirectional Diagram Editing.
 */

export function nextUniqueSwmmId(source: string, prefix: string): string {
  const existing = new Set<string>();
  for (const raw of source.split(/\r?\n/)) {
    const trimmed = raw.split(";")[0]?.trim();
    if (!trimmed || trimmed.startsWith("[")) continue;
    const tok = trimmed.split(/\s+/)[0];
    if (tok) existing.add(tok.toUpperCase());
  }
  let idx = 1;
  while (existing.has(`${prefix.toUpperCase()}${idx}`)) {
    idx++;
  }
  return `${prefix.toUpperCase()}${idx}`;
}

function appendLineToSection(source: string, sectionName: string, line: string): string {
  const lines = source.split(/\r?\n/);
  const header = `[${sectionName.toUpperCase()}]`;
  const idx = lines.findIndex((l) => l.trim().toUpperCase() === header);
  if (idx === -1) {
    return `${source.trimEnd()}\n\n${header}\n${line}\n`;
  }
  let insertAt = idx + 1;
  while (insertAt < lines.length && !lines[insertAt]!.trim().startsWith("[")) {
    insertAt++;
  }
  lines.splice(insertAt, 0, line);
  return lines.join("\n");
}

export function moveSwmmNode(source: string, nodeId: string, x: number, y: number): string {
  const lines = source.split(/\r?\n/);
  const coordIdx = lines.findIndex((l) => l.trim().toUpperCase() === "[COORDINATES]");
  const coordLine = `${nodeId.padEnd(16, " ")} ${x.toFixed(3).padEnd(18, " ")} ${y.toFixed(3)}`;
  if (coordIdx === -1) {
    return `${source.trimEnd()}\n\n[COORDINATES]\n;;Node           X-Coord            Y-Coord\n${coordLine}\n`;
  }
  const targetUpper = nodeId.toUpperCase();
  for (let i = coordIdx + 1; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (t.startsWith("[")) break;
    if (!t || t.startsWith(";")) continue;
    const tok = t.split(/\s+/)[0]?.toUpperCase();
    if (tok === targetUpper) {
      lines[i] = coordLine;
      return lines.join("\n");
    }
  }
  return appendLineToSection(source, "COORDINATES", coordLine);
}

export function addSwmmNode(
  source: string,
  section: "JUNCTIONS" | "OUTFALLS" | "STORAGE",
  id: string,
  x: number,
  y: number,
  defaults?: Record<string, string>,
): string {
  let line = "";
  if (section === "OUTFALLS") {
    line = `${id.padEnd(16, " ")} ${(defaults?.["elevation"] ?? "15.00").padEnd(10, " ")} ${(defaults?.["type"] ?? "FREE").padEnd(10, " ")} ${(defaults?.["stage"] ?? "").padEnd(16, " ")} ${defaults?.["gated"] ?? "NO"}`;
  } else if (section === "STORAGE") {
    line = `${id.padEnd(16, " ")} ${(defaults?.["elevation"] ?? "18.00").padEnd(8, " ")} ${(defaults?.["maxDepth"] ?? "3.50").padEnd(10, " ")} ${(defaults?.["initDepth"] ?? "0.25").padEnd(10, " ")} ${(defaults?.["shape"] ?? "FUNCTIONAL").padEnd(10, " ")} ${defaults?.["params"] ?? "1200 0 500"}`;
  } else {
    line = `${id.padEnd(16, " ")} ${(defaults?.["elevation"] ?? "20.00").padEnd(10, " ")} ${(defaults?.["maxDepth"] ?? "3.00").padEnd(10, " ")} ${(defaults?.["initDepth"] ?? "0.00").padEnd(10, " ")} ${(defaults?.["surDepth"] ?? "0.00").padEnd(10, " ")} ${defaults?.["aPond"] ?? "25.0"}`;
  }
  const updated = appendLineToSection(source, section, line);
  return moveSwmmNode(updated, id, x, y);
}

export function connectSwmmLink(
  source: string,
  section: "CONDUITS" | "WEIRS" | "ORIFICES" | "PUMPS",
  id: string,
  node1: string,
  node2: string,
  defaults?: Record<string, string>,
): string {
  let line = "";
  if (section === "WEIRS") {
    line = `${id.padEnd(16, " ")} ${node1.padEnd(16, " ")} ${node2.padEnd(16, " ")} ${(defaults?.["type"] ?? "TRANSVERSE").padEnd(12, " ")} ${(defaults?.["offset"] ?? "1.00").padEnd(10, " ")} ${defaults?.["cd"] ?? "1.84"}`;
  } else if (section === "ORIFICES") {
    line = `${id.padEnd(16, " ")} ${node1.padEnd(16, " ")} ${node2.padEnd(16, " ")} ${(defaults?.["type"] ?? "SIDE").padEnd(12, " ")} ${(defaults?.["offset"] ?? "0.00").padEnd(10, " ")} ${defaults?.["cd"] ?? "0.65"}`;
  } else if (section === "PUMPS") {
    line = `${id.padEnd(16, " ")} ${node1.padEnd(16, " ")} ${node2.padEnd(16, " ")} ${(defaults?.["curve"] ?? "*").padEnd(16, " ")} ${defaults?.["status"] ?? "ON"}`;
  } else {
    line = `${id.padEnd(16, " ")} ${node1.padEnd(16, " ")} ${node2.padEnd(16, " ")} ${(defaults?.["length"] ?? "150.00").padEnd(10, " ")} ${(defaults?.["roughness"] ?? "0.013").padEnd(10, " ")} ${(defaults?.["inOffset"] ?? "0.00").padEnd(10, " ")} ${defaults?.["outOffset"] ?? "0.00"}`;
  }
  let updated = appendLineToSection(source, section, line);
  if (section === "CONDUITS") {
    const xsecLine = `${id.padEnd(16, " ")} ${(defaults?.["shape"] ?? "CIRCULAR").padEnd(12, " ")} ${(defaults?.["geom1"] ?? "1.00").padEnd(10, " ")} 0.00       0.00       0.00       1`;
    updated = appendLineToSection(updated, "XSECTIONS", xsecLine);
  }
  return updated;
}

export function deleteSwmmElement(source: string, id: string): string {
  const target = id.toUpperCase();
  const lines = source.split(/\r?\n/);
  const kept = lines.filter((raw) => {
    const t = raw.split(";")[0]?.trim();
    if (!t || t.startsWith("[")) return true;
    const tok = t.split(/\s+/)[0]?.toUpperCase();
    return tok !== target;
  });
  return kept.join("\n");
}
