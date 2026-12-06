// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structural & Geotechnical Formats:
 *  - SAF (Structural Analysis Format) canonical IR + SAP2000 (.s2k) & STAAD.Pro (.std) parsers
 *  - SAF -> OpenSees bridge (`safToOpenSeesModel`)
 *  - AGS 4.0 Geotechnical Borehole/SPT/Lab Parser, Serializer & Validator
 *  - Itasca FLAC/FLAC3D FISH Deck Parser & Simplified Bishop Slope Stability Safety Factor
 */

import type { OpenSeesElement, OpenSeesMaterial, OpenSeesModel } from "./opensees.js";

// ── SAF / SAP2000 (.s2k) / STAAD.Pro (.std) ─────────────────────────────

export interface SafJoint {
  name: string;
  x: number;
  y: number;
  z: number;
  restraints?: [number, number, number, number, number, number];
}

export interface SafMaterial {
  name: string;
  eModulus: number;
  poisson?: number;
  unitWeight?: number;
}

export interface SafSection {
  name: string;
  area: number;
  iz: number;
  iy?: number;
}

export interface SafMember {
  name: string;
  startJoint: string;
  endJoint: string;
  section?: string;
  material?: string;
  memberType: "beam" | "column" | "truss";
}

export interface SafNodalLoad {
  joint: string;
  loadCase: string;
  fx: number;
  fy: number;
  fz: number;
  mx?: number;
  my?: number;
  mz?: number;
}

export interface SafStructuralModel {
  sourceFormat: "SAF" | "SAP2000" | "STAAD";
  units: { force: string; length: string };
  joints: SafJoint[];
  materials: SafMaterial[];
  sections: SafSection[];
  members: SafMember[];
  nodalLoads: SafNodalLoad[];
}

function parseS2kKeyValues(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z0-9_]+)=("([^"]*)"|\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    out[m[1]!.toUpperCase()] = m[3] ?? m[2]!;
  }
  return out;
}

export function parseSap2000S2k(source: string): SafStructuralModel {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const joints = new Map<string, SafJoint>();
  const materials: SafMaterial[] = [];
  const sections: SafSection[] = [];
  const members: SafMember[] = [];
  const nodalLoads: SafNodalLoad[] = [];
  let section = "";

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("$") || line.startsWith(";")) continue;
    const tableMatch = /^TABLE:\s*"([^"]+)"/i.exec(line);
    if (tableMatch) {
      section = tableMatch[1]!.toUpperCase();
      continue;
    }
    if (line.startsWith("END TABLE")) {
      section = "";
      continue;
    }

    const kv = parseS2kKeyValues(line);
    if (section === "JOINT COORDINATES" && kv["JOINT"]) {
      joints.set(kv["JOINT"]!, {
        name: kv["JOINT"]!,
        x: Number(kv["XORDR"] ?? kv["X"] ?? 0),
        y: Number(kv["YORDR"] ?? kv["Y"] ?? 0),
        z: Number(kv["ZORDR"] ?? kv["Z"] ?? 0),
      });
    } else if (section === "JOINT RESTRAINT ASSIGNMENTS" && kv["JOINT"]) {
      const j = joints.get(kv["JOINT"]!);
      if (j) {
        const flag = (k: string) => (kv[k]?.toUpperCase() === "YES" || kv[k] === "1" ? 1 : 0);
        j.restraints = [flag("U1"), flag("U2"), flag("U3"), flag("R1"), flag("R2"), flag("R3")];
      }
    } else if (section === "CONNECTIVITY - FRAME" && kv["FRAME"]) {
      members.push({
        name: kv["FRAME"]!,
        startJoint: kv["JOINTI"] ?? "",
        endJoint: kv["JOINTJ"] ?? "",
        ...(kv["SECTION"] ? { section: kv["SECTION"] } : {}),
        memberType: "beam",
      });
    } else if (section.startsWith("MATERIAL PROPERTIES") && kv["MATERIAL"]) {
      materials.push({
        name: kv["MATERIAL"]!,
        eModulus: Number(kv["E1"] ?? kv["E"] ?? 200e9),
        ...(kv["U12"] ? { poisson: Number(kv["U12"]) } : {}),
      });
    } else if (section === "FRAME SECTION PROPERTIES 01 - GENERAL" && kv["SECTIONNAME"]) {
      sections.push({
        name: kv["SECTIONNAME"]!,
        area: Number(kv["AREA"] ?? 0.01),
        iz: Number(kv["I33"] ?? 1e-4),
        ...(kv["I22"] ? { iy: Number(kv["I22"]) } : {}),
      });
    } else if (section === "JOINT LOADS - FORCE" && kv["JOINT"]) {
      nodalLoads.push({
        joint: kv["JOINT"]!,
        loadCase: kv["LOADPAT"] ?? "DEAD",
        fx: Number(kv["F1"] ?? 0),
        fy: Number(kv["F2"] ?? 0),
        fz: Number(kv["F3"] ?? 0),
        mx: Number(kv["M1"] ?? 0),
        my: Number(kv["M2"] ?? 0),
        mz: Number(kv["M3"] ?? 0),
      });
    }
  }

  return {
    sourceFormat: "SAP2000",
    units: { force: "N", length: "m" },
    joints: [...joints.values()],
    materials,
    sections,
    members,
    nodalLoads,
  };
}

export function parseStaadStd(source: string): SafStructuralModel {
  const lines = source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\*.*$/, "").trim());
  const joints = new Map<string, SafJoint>();
  const materials: SafMaterial[] = [];
  const sections: SafSection[] = [];
  const members: SafMember[] = [];
  const nodalLoads: SafNodalLoad[] = [];
  let mode = "";
  let currentLoad = "LOAD1";

  for (const line of lines) {
    if (!line) continue;
    const up = line.toUpperCase();
    if (up.startsWith("JOINT COORDINATES")) {
      mode = "JOINTS";
      continue;
    }
    if (up.startsWith("MEMBER INCIDENCES")) {
      mode = "MEMBERS";
      continue;
    }
    if (up.startsWith("SUPPORTS")) {
      mode = "SUPPORTS";
      continue;
    }
    if (up.startsWith("JOINT LOAD")) {
      mode = "JLOAD";
      continue;
    }
    if (up.startsWith("LOAD ")) {
      currentLoad = line.split(/\s+/)[1] ?? "LOAD1";
      continue;
    }
    if (up.startsWith("CONSTANTS") || up.startsWith("MEMBER PROPERTY") || up.startsWith("PERFORM")) {
      mode = up.startsWith("CONSTANTS") ? "CONSTANTS" : up.startsWith("MEMBER PROPERTY") ? "MPROP" : "";
      continue;
    }

    if (mode === "JOINTS") {
      for (const chunk of line
        .split(";")
        .map((c) => c.trim())
        .filter(Boolean)) {
        const p = chunk.split(/\s+/);
        if (p.length >= 4) {
          joints.set(p[0]!, { name: p[0]!, x: Number(p[1]), y: Number(p[2]), z: Number(p[3]) });
        }
      }
    } else if (mode === "MEMBERS") {
      for (const chunk of line
        .split(";")
        .map((c) => c.trim())
        .filter(Boolean)) {
        const p = chunk.split(/\s+/);
        if (p.length >= 3) {
          members.push({ name: p[0]!, startJoint: p[1]!, endJoint: p[2]!, memberType: "beam" });
        }
      }
    } else if (mode === "SUPPORTS") {
      const m = /^(\S+)\s+(PINNED|FIXED)/i.exec(line);
      if (m && joints.has(m[1]!)) {
        joints.get(m[1]!)!.restraints = m[2]!.toUpperCase() === "PINNED" ? [1, 1, 1, 0, 0, 0] : [1, 1, 1, 1, 1, 1];
      }
    } else if (mode === "JLOAD") {
      const tokens = line.split(/\s+/);
      const jName = tokens[0];
      if (jName && joints.has(jName)) {
        let fx = 0;
        let fy = 0;
        let fz = 0;
        for (let i = 1; i + 1 < tokens.length; i += 2) {
          const dir = tokens[i]!.toUpperCase();
          const val = Number(tokens[i + 1]);
          if (dir === "FX") fx = val;
          else if (dir === "FY") fy = val;
          else if (dir === "FZ") fz = val;
        }
        nodalLoads.push({ joint: jName, loadCase: currentLoad, fx, fy, fz });
      }
    } else if (mode === "CONSTANTS") {
      const em = /\bE\s+([0-9eE.+-]+)/i.exec(line);
      if (em) materials.push({ name: "STAAD_MAT", eModulus: Number(em[1]) });
    }
  }

  return {
    sourceFormat: "STAAD",
    units: { force: "N", length: "m" },
    joints: [...joints.values()],
    materials,
    sections,
    members,
    nodalLoads,
  };
}

export function safToOpenSeesModel(saf: SafStructuralModel): OpenSeesModel {
  const jointTag = new Map<string, number>();
  saf.joints.forEach((j, idx) => jointTag.set(j.name, idx + 1));

  const is2D = saf.joints.every((j) => Math.abs(j.z) < 1e-9);
  const ndm = is2D ? 2 : 2; // Map planar X-Y SAF model to 2D OpenSees
  const ndf = 3;

  const nodes = saf.joints.map((j, idx) => ({
    tag: idx + 1,
    coords: is2D ? [j.x, j.y] : [j.x, j.y, j.z],
  }));
  const fixes = saf.joints
    .filter((j) => j.restraints && j.restraints.some((r) => r !== 0))
    .map((j) => ({
      nodeTag: jointTag.get(j.name)!,
      dofs: [j.restraints![0], j.restraints![1], j.restraints![5]],
    }));

  const defaultE = saf.materials[0]?.eModulus ?? 200e9;
  const defaultA = saf.sections[0]?.area ?? 0.01;
  const defaultIz = saf.sections[0]?.iz ?? 1e-4;
  const materials: OpenSeesMaterial[] = [{ type: "Elastic", tag: 1, params: [defaultE] }];

  const secMap = new Map<string, SafSection>();
  for (const s of saf.sections) secMap.set(s.name, s);

  const elements: OpenSeesElement[] = saf.members.map((m, idx) => {
    const sec = m.section ? secMap.get(m.section) : undefined;
    const nI = jointTag.get(m.startJoint) ?? 1;
    const nJ = jointTag.get(m.endJoint) ?? 1;
    return {
      type: m.memberType === "truss" ? "truss" : "elasticBeamColumn",
      tag: idx + 1,
      nodes: [nI, nJ],
      params:
        m.memberType === "truss" ? [sec?.area ?? defaultA] : [sec?.area ?? defaultA, defaultE, sec?.iz ?? defaultIz],
      ...(m.memberType === "truss" ? { materialTag: 1 } : { transfTag: 1 }),
    };
  });

  const loads = saf.nodalLoads.map((l) => ({
    nodeTag: jointTag.get(l.joint) ?? 1,
    forces: [l.fx, l.fy, l.mz ?? 0],
  }));

  return {
    ndm,
    ndf,
    variables: {},
    nodes,
    fixes,
    materials,
    geomTransfs: [{ type: "Linear", tag: 1 }],
    elements,
    timeSeries: [{ type: "Linear", tag: 1, args: [] }],
    patterns: loads.length > 0 ? [{ type: "Plain", tag: 1, timeSeriesTag: 1, loads, spConstraints: [] }] : [],
    recorders: [],
    analysis: {},
  };
}

// ── AGS 4.0 Geotechnical Data Format ────────────────────────────────────

export interface AgsGroup {
  name: string;
  headings: string[];
  units: string[];
  types: string[];
  rows: Array<Record<string, string>>;
}

export interface AgsDocument {
  groups: Record<string, AgsGroup>;
}

export interface AgsValidationIssue {
  severity: "error" | "warning";
  code: string;
  group: string;
  message: string;
}

function parseCsvQuotedRow(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export function parseAgs4(text: string): AgsDocument {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const groups: Record<string, AgsGroup> = {};
  let current: AgsGroup | null = null;

  for (const line of lines) {
    const cols = parseCsvQuotedRow(line);
    const descriptor = cols[0];
    if (descriptor === "GROUP" && cols[1]) {
      current = { name: cols[1], headings: [], units: [], types: [], rows: [] };
      groups[current.name] = current;
    } else if (descriptor === "HEADING" && current) {
      current.headings = cols.slice(1);
    } else if (descriptor === "UNIT" && current) {
      current.units = cols.slice(1);
    } else if (descriptor === "TYPE" && current) {
      current.types = cols.slice(1);
    } else if (descriptor === "DATA" && current) {
      const row: Record<string, string> = {};
      current.headings.forEach((h, idx) => {
        row[h] = cols[idx + 1] ?? "";
      });
      current.rows.push(row);
    }
  }
  return { groups };
}

export function serializeAgs4(doc: AgsDocument): string {
  const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const lines: string[] = [];
  for (const grp of Object.values(doc.groups)) {
    lines.push(`${quote("GROUP")},${quote(grp.name)}`);
    lines.push([quote("HEADING"), ...grp.headings.map(quote)].join(","));
    lines.push([quote("UNIT"), ...grp.units.map(quote)].join(","));
    lines.push([quote("TYPE"), ...grp.types.map(quote)].join(","));
    for (const r of grp.rows) {
      lines.push([quote("DATA"), ...grp.headings.map((h) => quote(r[h] ?? ""))].join(","));
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export function validateAgs4(doc: AgsDocument): { valid: boolean; issues: AgsValidationIssue[] } {
  const issues: AgsValidationIssue[] = [];
  if (!doc.groups["PROJ"])
    issues.push({
      severity: "error",
      code: "AGS_MISSING_PROJ",
      group: "PROJ",
      message: "Missing required PROJ group.",
    });
  const loca = doc.groups["LOCA"];
  if (!loca) {
    issues.push({
      severity: "error",
      code: "AGS_MISSING_LOCA",
      group: "LOCA",
      message: "Missing required LOCA group.",
    });
    return { valid: false, issues };
  }
  const locIds = new Set(loca.rows.map((r) => r["LOCA_ID"]).filter(Boolean));
  for (const gName of ["GEOL", "ISPT", "SAMP"]) {
    const grp = doc.groups[gName];
    if (!grp) continue;
    for (const r of grp.rows) {
      const lid = r["LOCA_ID"];
      if (lid && !locIds.has(lid)) {
        issues.push({
          severity: "error",
          code: "AGS_DANGLING_LOCA_ID",
          group: gName,
          message: `${gName} references unknown LOCA_ID '${lid}'.`,
        });
      }
      if (gName === "GEOL") {
        const top = Number(r["GEOL_TOP"] ?? 0);
        const base = Number(r["GEOL_BASE"] ?? 0);
        if (base < top) {
          issues.push({
            severity: "error",
            code: "AGS_INVERTED_DEPTH",
            group: "GEOL",
            message: `GEOL base (${base}) < top (${top}) on '${lid ?? ""}'.`,
          });
        }
      }
    }
  }
  return { valid: !issues.some((i) => i.severity === "error"), issues };
}

// ── FLAC FISH & Simplified Bishop Slope Stability ───────────────────────

export interface FlacDeckSummary {
  constitutiveModels: string[];
  properties: Record<string, number>;
  fishFunctions: string[];
  commands: string[];
}

export function parseFlacFish(source: string): FlacDeckSummary {
  const lines = source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/;.*$/, "").trim())
    .filter(Boolean);
  const constitutiveModels: string[] = [];
  const properties: Record<string, number> = {};
  const fishFunctions: string[] = [];
  const commands: string[] = [];

  for (const line of lines) {
    commands.push(line);
    const modM = /^(?:zone\s+cmodel\s+assign|model)\s+(\S+)/i.exec(line);
    if (modM) constitutiveModels.push(modM[1]!);

    const fishM = /^fish\s+define\s+([A-Za-z_]\w*)/i.exec(line);
    if (fishM) fishFunctions.push(fishM[1]!);

    const propRe = /\b(density|bulk|shear|cohesion|friction|tension)\s*=?\s*([0-9eE.+-]+)/gi;
    let pm: RegExpExecArray | null;
    while ((pm = propRe.exec(line)) !== null) {
      properties[pm[1]!.toLowerCase()] = Number(pm[2]);
    }
  }
  return { constitutiveModels, properties, fishFunctions, commands };
}

export interface BishopSlice {
  widthM: number;
  weightKN: number;
  baseAngleRad: number;
  cohesionKPa: number;
  frictionAngleRad: number;
  porePressureKPa?: number;
}

/**
 * Simplified Bishop method of slices for circular slope Factor of Safety (FoS).
 */
export function computeBishopSlopeSafetyFactor(slices: readonly BishopSlice[]): {
  factorOfSafety: number;
  iterations: number;
  converged: boolean;
} {
  let fos = 1.5;
  let converged = false;
  let iter = 0;

  for (iter = 1; iter <= 80; iter++) {
    let num = 0;
    let den = 0;
    for (const s of slices) {
      const sinA = Math.sin(s.baseAngleRad);
      const cosA = Math.cos(s.baseAngleRad);
      const tanPhi = Math.tan(s.frictionAngleRad);
      const u = s.porePressureKPa ?? 0;
      const mAlpha = Math.max(0.2, cosA + (sinA * tanPhi) / fos);
      const resistant = s.cohesionKPa * s.widthM + (s.weightKN - u * s.widthM) * tanPhi;
      num += Math.max(0, resistant) / mAlpha;
      den += s.weightKN * sinA;
    }
    const nextFos = Math.abs(den) > 1e-9 ? num / den : 999;
    if (Math.abs(nextFos - fos) < 1e-5) {
      fos = nextFos;
      converged = true;
      break;
    }
    fos = 0.5 * fos + 0.5 * nextFos;
  }

  return { factorOfSafety: fos, iterations: iter, converged };
}
