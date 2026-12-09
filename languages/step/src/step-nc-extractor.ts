// SPDX-License-Identifier: AGPL-3.0-or-later

import { splitStepArgs, type Vec3 } from "./step-utils.js";

export type StepNcToolType = "flat" | "ball" | "bullnose" | "drill" | "face" | "vbit";

export interface StepNcMachiningTool {
  id: number;
  name?: string | undefined;
  type: StepNcToolType;
  diameter: number;
  fluteLength: number;
  cornerRadius?: number | undefined;
}

export interface StepNcMachiningStock {
  min: [number, number, number];
  max: [number, number, number];
  material?: string | undefined;
}

export type StepNcSegmentKind = "rapid" | "cut" | "plunge";

export interface StepNcMachiningSegment {
  kind: StepNcSegmentKind;
  start: [number, number, number];
  end: [number, number, number];
  toolId: number;
  feedRate?: number | undefined;
  spindleRpm?: number | undefined;
  opLabel?: string | undefined;
  sourceLine?: number | undefined;
}

export interface StepNcMachiningProgram {
  name: string;
  format: "step-nc";
  units: "mm" | "in";
  stock: StepNcMachiningStock;
  tools: Record<number, StepNcMachiningTool>;
  segments: StepNcMachiningSegment[];
}

export interface StepNcExtractionOptions {
  defaultStockMarginMm?: number | undefined;
  stepOverRatio?: number | undefined;
}

interface StepEntityRecord {
  id: number;
  name: string;
  args: string;
  line: number;
  argList: string[];
}

interface Placement3D {
  origin: Vec3;
  xAxis: Vec3;
  yAxis: Vec3;
  zAxis: Vec3;
}

interface ToolParams {
  toolId: number;
  feedRate?: number | undefined;
  spindleRpm?: number | undefined;
}

const IDENTITY_PLACEMENT: Placement3D = {
  origin: [0, 0, 0],
  xAxis: [1, 0, 0],
  yAxis: [0, 1, 0],
  zAxis: [0, 0, 1],
};

const TOOL_ENTITY_NAMES = new Set([
  "MILLING_CUTTING_TOOL",
  "ENDMILL",
  "BALL_ENDMILL",
  "BULLNOSE_ENDMILL",
  "FACEMILL",
  "TWIST_DRILL",
  "DRILL",
  "CENTER_DRILL",
  "CHAMFERING_TOOL",
  "COUNTERSINK",
  "REAMER",
  "TAP",
  "SLOT_MILL",
]);

const PROFILE_ENTITY_NAMES = new Set([
  "RECTANGULAR_CLOSED_PROFILE",
  "CIRCULAR_CLOSED_PROFILE",
  "GENERAL_CLOSED_PROFILE",
  "LINEAR_PROFILE",
  "SQUARE_U_PROFILE",
  "ROUNDED_U_PROFILE",
  "TEE_PROFILE",
  "VEE_PROFILE",
  "OPEN_PROFILE",
]);

const FEATURE_ENTITY_NAMES = new Set([
  "PLANAR_FACE",
  "CLOSED_POCKET",
  "OPEN_POCKET",
  "ROUND_HOLE",
  "SLOT",
  "STEP",
  "BOSS",
  "GENERAL_OUTSIDE_PROFILE",
  "TWO5D_MANUFACTURING_FEATURE",
]);

/**
 * Strips STEP `/* ... *\/` comments outside single-quoted strings while preserving newlines
 * so 1-based line numbers remain accurate.
 */
function stripStepCommentsPreservingLines(text: string): string {
  let out = "";
  let i = 0;
  const len = text.length;
  let inString = false;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 39 /* ' */) {
      inString = !inString;
      out += "'";
      i++;
      if (inString && i < len && text.charCodeAt(i) === 39) {
        // Empty string '' or escaped quote inside string handled symmetrically
      }
      continue;
    }
    if (!inString && ch === 47 /* / */ && text.charCodeAt(i + 1) === 42 /* * */) {
      out += "  ";
      i += 2;
      while (i < len && !(text.charCodeAt(i) === 42 /* * */ && text.charCodeAt(i + 1) === 47 /* / */)) {
        out += text.charCodeAt(i) === 10 /* \n */ ? "\n" : " ";
        i++;
      }
      if (i < len) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += text[i]!;
    i++;
  }
  return out;
}

/**
 * Detects whether a STEP Part 21 document is a STEP-NC (ISO 10303-238 / AP238 / ISO 14649)
 * machining file rather than a plain B-Rep geometry STEP file (e.g. AP214/AP203).
 */
export function isStepNcContent(stepText: string): boolean {
  if (!stepText) return false;
  const cleaned = stripStepCommentsPreservingLines(stepText);
  return (
    /\b(?:MACHINING_WORKINGSTEP|MILLING_CUTTING_TOOL|MACHINING_PROCESS|CUTTER_LOCATION_TRAJECTORY)\b/i.test(cleaned) ||
    /\bPROJECT\s*\(/i.test(cleaned) ||
    /AP238/i.test(cleaned) ||
    /ISO[-_ ]?14649/i.test(cleaned)
  );
}

function parseStepEntities(stepText: string): {
  ordered: StepEntityRecord[];
  byId: Map<number, StepEntityRecord>;
} {
  const cleaned = stripStepCommentsPreservingLines(stepText);
  const ordered: StepEntityRecord[] = [];
  const byId = new Map<number, StepEntityRecord>();

  let i = 0;
  let line = 1;
  const len = cleaned.length;

  const advance = (count = 1): void => {
    for (let k = 0; k < count && i < len; k++) {
      if (cleaned.charCodeAt(i) === 10 /* \n */) line++;
      i++;
    }
  };

  while (i < len) {
    const ch = cleaned.charCodeAt(i);
    if (ch === 39 /* ' */) {
      advance();
      while (i < len) {
        if (cleaned.charCodeAt(i) === 39) {
          advance();
          if (i < len && cleaned.charCodeAt(i) === 39) {
            advance();
            continue;
          }
          break;
        }
        advance();
      }
      continue;
    }

    if (ch !== 35 /* # */) {
      advance();
      continue;
    }

    const startLine = line;
    advance(); // skip '#'
    const idStart = i;
    while (i < len && cleaned.charCodeAt(i) >= 48 && cleaned.charCodeAt(i) <= 57) {
      advance();
    }
    if (i === idStart) continue;
    const id = Number.parseInt(cleaned.slice(idStart, i), 10);

    while (i < len && cleaned.charCodeAt(i) <= 32) advance();
    if (i >= len || cleaned.charCodeAt(i) !== 61 /* = */) continue;
    advance(); // skip '='

    while (i < len && cleaned.charCodeAt(i) <= 32) advance();
    if (i >= len) break;

    const nameStart = i;
    while (
      i < len &&
      ((cleaned.charCodeAt(i) >= 65 && cleaned.charCodeAt(i) <= 90) ||
        (cleaned.charCodeAt(i) >= 97 && cleaned.charCodeAt(i) <= 122) ||
        (cleaned.charCodeAt(i) >= 48 && cleaned.charCodeAt(i) <= 57) ||
        cleaned.charCodeAt(i) === 95)
    ) {
      advance();
    }
    const name = cleaned.slice(nameStart, i).toUpperCase();
    if (!name) continue;

    while (i < len && cleaned.charCodeAt(i) <= 32) advance();
    if (i >= len || cleaned.charCodeAt(i) !== 40 /* ( */) continue;
    advance(); // skip '('

    const argsStart = i;
    let depth = 1;
    let inString = false;
    while (i < len && depth > 0) {
      const c = cleaned.charCodeAt(i);
      if (c === 39 /* ' */) {
        if (inString && cleaned.charCodeAt(i + 1) === 39) {
          advance(2);
          continue;
        }
        inString = !inString;
      } else if (!inString) {
        if (c === 40 /* ( */) depth++;
        else if (c === 41 /* ) */) {
          depth--;
          if (depth === 0) break;
        } else if (c === 59 /* ; */) {
          break;
        }
      }
      advance();
    }

    const args = cleaned.slice(argsStart, i);
    if (i < len && cleaned.charCodeAt(i) === 41 /* ) */) advance();
    while (i < len && cleaned.charCodeAt(i) <= 32) advance();
    if (i < len && cleaned.charCodeAt(i) === 59 /* ; */) advance();

    const record: StepEntityRecord = {
      id,
      name,
      args,
      line: startLine,
      argList: splitStepArgs(args),
    };
    ordered.push(record);
    byId.set(id, record);
  }

  return { ordered, byId };
}

function parseStringLiteral(arg: string | undefined): string | undefined {
  if (!arg) return undefined;
  const trimmed = arg.trim();
  if (trimmed.length < 2 || trimmed[0] !== "'" || trimmed[trimmed.length - 1] !== "'") {
    return undefined;
  }
  const inner = trimmed.slice(1, -1).replace(/''/g, "'").trim();
  return inner.length > 0 ? inner : undefined;
}

function parseNumberArg(arg: string | undefined): number | undefined {
  if (!arg) return undefined;
  const trimmed = arg.trim();
  if (!trimmed || trimmed === "$" || trimmed === "*" || trimmed.includes("#")) return undefined;
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(trimmed)) return undefined;
  const val = Number.parseFloat(trimmed);
  return Number.isFinite(val) ? val : undefined;
}

function extractRefIds(arg: string | undefined): number[] {
  if (!arg) return [];
  const refs: number[] = [];
  let inString = false;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg.charCodeAt(i);
    if (ch === 39 /* ' */) {
      if (inString && arg.charCodeAt(i + 1) === 39) {
        i++;
        continue;
      }
      inString = !inString;
    } else if (!inString && ch === 35 /* # */) {
      const start = i + 1;
      let end = start;
      while (end < arg.length && arg.charCodeAt(end) >= 48 && arg.charCodeAt(end) <= 57) end++;
      if (end > start) {
        refs.push(Number.parseInt(arg.slice(start, end), 10));
        i = end - 1;
      }
    }
  }
  return refs;
}

function parseSingleRefId(arg: string | undefined): number | undefined {
  if (!arg) return undefined;
  const trimmed = arg.trim();
  if (!trimmed.startsWith("#")) return undefined;
  const m = /^#(\d+)$/.exec(trimmed);
  return m ? Number.parseInt(m[1]!, 10) : undefined;
}

function parseTupleNumbers(arg: string | undefined): number[] {
  if (!arg) return [];
  let inner = arg.trim();
  if (inner.startsWith("(") && inner.endsWith(")")) {
    inner = inner.slice(1, -1);
  }
  const parts = splitStepArgs(inner);
  const nums: number[] = [];
  for (const part of parts) {
    const v = parseNumberArg(part);
    if (v !== undefined) nums.push(v);
  }
  return nums;
}

function resolveLengthValue(arg: string | undefined, byId: Map<number, StepEntityRecord>): number | undefined {
  const direct = parseNumberArg(arg);
  if (direct !== undefined) return direct;
  const ref = parseSingleRefId(arg);
  if (ref === undefined) return undefined;
  const ent = byId.get(ref);
  if (!ent) return undefined;
  for (const a of ent.argList) {
    const v = parseNumberArg(a);
    if (v !== undefined) return v;
  }
  return undefined;
}

function normalizeVec3(v: Vec3, fallback: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return [...fallback];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function dotVec3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function crossVec3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function resolveCartesianPoint(id: number, byId: Map<number, StepEntityRecord>): Vec3 | undefined {
  const ent = byId.get(id);
  if (!ent || ent.name !== "CARTESIAN_POINT") return undefined;
  const coords = parseTupleNumbers(ent.argList[1] ?? ent.argList[0]);
  if (coords.length < 2) return undefined;
  return [coords[0] ?? 0, coords[1] ?? 0, coords[2] ?? 0];
}

function resolveDirection(id: number, byId: Map<number, StepEntityRecord>): Vec3 | undefined {
  const ent = byId.get(id);
  if (!ent || ent.name !== "DIRECTION") return undefined;
  const coords = parseTupleNumbers(ent.argList[1] ?? ent.argList[0]);
  if (coords.length < 2) return undefined;
  return normalizeVec3([coords[0] ?? 0, coords[1] ?? 0, coords[2] ?? 0], [0, 0, 1]);
}

function resolvePlacement(id: number | undefined, byId: Map<number, StepEntityRecord>): Placement3D {
  if (id === undefined) return IDENTITY_PLACEMENT;
  const ent = byId.get(id);
  if (!ent) return IDENTITY_PLACEMENT;
  if (ent.name === "CARTESIAN_POINT") {
    const pt = resolveCartesianPoint(id, byId);
    return pt ? { ...IDENTITY_PLACEMENT, origin: pt } : IDENTITY_PLACEMENT;
  }
  if (ent.name !== "AXIS2_PLACEMENT_3D" && ent.name !== "AXIS2_PLACEMENT_2D") {
    return IDENTITY_PLACEMENT;
  }

  const locRef = parseSingleRefId(ent.argList[1]);
  const origin: Vec3 = locRef !== undefined ? (resolveCartesianPoint(locRef, byId) ?? [0, 0, 0]) : [0, 0, 0];

  const axisRef = parseSingleRefId(ent.argList[2]);
  const rawZ: Vec3 = axisRef !== undefined ? (resolveDirection(axisRef, byId) ?? [0, 0, 1]) : [0, 0, 1];
  const zAxis = normalizeVec3(rawZ, [0, 0, 1]);

  const refDirRef = parseSingleRefId(ent.argList[3]);
  const fallbackX: Vec3 = Math.abs(zAxis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const rawX: Vec3 = refDirRef !== undefined ? (resolveDirection(refDirRef, byId) ?? fallbackX) : fallbackX;
  const proj = dotVec3(rawX, zAxis);
  const orthoX: Vec3 = [rawX[0] - proj * zAxis[0], rawX[1] - proj * zAxis[1], rawX[2] - proj * zAxis[2]];
  const xAxis = normalizeVec3(orthoX, fallbackX);
  const yAxis = normalizeVec3(crossVec3(zAxis, xAxis), [0, 1, 0]);

  return { origin, xAxis, yAxis, zAxis };
}

function transformPoint(p: Placement3D, local: Vec3): Vec3 {
  return [
    p.origin[0] + local[0] * p.xAxis[0] + local[1] * p.yAxis[0] + local[2] * p.zAxis[0],
    p.origin[1] + local[0] * p.xAxis[1] + local[1] * p.yAxis[1] + local[2] * p.zAxis[1],
    p.origin[2] + local[0] * p.xAxis[2] + local[1] * p.yAxis[2] + local[2] * p.zAxis[2],
  ];
}

function resolvePlaneZ(id: number | undefined, byId: Map<number, StepEntityRecord>): number | undefined {
  if (id === undefined) return undefined;
  const ent = byId.get(id);
  if (!ent) return undefined;
  if (ent.name === "PLANE" || ent.name === "ELEMENTARY_SURFACE") {
    const placeRef = parseSingleRefId(ent.argList[1]) ?? extractRefIds(ent.args)[0];
    if (placeRef !== undefined) {
      return resolvePlacement(placeRef, byId).origin[2];
    }
  }
  if (ent.name === "AXIS2_PLACEMENT_3D" || ent.name === "CARTESIAN_POINT") {
    return resolvePlacement(id, byId).origin[2];
  }
  return undefined;
}

function resolveCurvePoints(curveId: number, byId: Map<number, StepEntityRecord>, visited = new Set<number>()): Vec3[] {
  if (visited.has(curveId)) return [];
  visited.add(curveId);

  const ent = byId.get(curveId);
  if (!ent) return [];

  if (ent.name === "POLYLINE") {
    const refs = extractRefIds(ent.argList[1] ?? ent.args);
    const pts: Vec3[] = [];
    for (const r of refs) {
      const pt = resolveCartesianPoint(r, byId);
      if (pt) pts.push(pt);
    }
    return pts;
  }

  if (ent.name === "B_SPLINE_CURVE" || ent.name === "B_SPLINE_CURVE_WITH_KNOTS" || ent.name === "BEZIER_CURVE") {
    const refs = extractRefIds(ent.argList[2] ?? ent.args);
    const pts: Vec3[] = [];
    for (const r of refs) {
      const pt = resolveCartesianPoint(r, byId);
      if (pt) pts.push(pt);
    }
    return pts;
  }

  if (ent.name === "LINE") {
    const pRef = parseSingleRefId(ent.argList[1]);
    const dirRef = parseSingleRefId(ent.argList[2]);
    if (pRef !== undefined) {
      const p0 = resolveCartesianPoint(pRef, byId);
      if (p0) {
        const dirEnt = dirRef !== undefined ? byId.get(dirRef) : undefined;
        if (dirEnt?.name === "VECTOR") {
          const dRef = parseSingleRefId(dirEnt.argList[1]);
          const mag = parseNumberArg(dirEnt.argList[2]) ?? 1;
          const dir: Vec3 = dRef !== undefined ? (resolveDirection(dRef, byId) ?? [1, 0, 0]) : [1, 0, 0];
          return [p0, [p0[0] + dir[0] * mag, p0[1] + dir[1] * mag, p0[2] + dir[2] * mag]];
        }
        return [p0];
      }
    }
  }

  if (ent.name === "COMPOSITE_CURVE") {
    const segRefs = extractRefIds(ent.argList[1] ?? ent.args);
    const allPts: Vec3[] = [];
    for (const segRef of segRefs) {
      const segEnt = byId.get(segRef);
      if (!segEnt) continue;
      const parentRefs = extractRefIds(segEnt.args);
      for (const pr of parentRefs) {
        const subPts = resolveCurvePoints(pr, byId, visited);
        if (subPts.length > 0) {
          if (
            allPts.length > 0 &&
            Math.hypot(
              allPts[allPts.length - 1]![0] - subPts[0]![0],
              allPts[allPts.length - 1]![1] - subPts[0]![1],
              allPts[allPts.length - 1]![2] - subPts[0]![2],
            ) < 1e-4
          ) {
            allPts.push(...subPts.slice(1));
          } else {
            allPts.push(...subPts);
          }
        }
      }
    }
    return allPts;
  }

  return [];
}

function mapToolType(entityName: string): StepNcToolType {
  switch (entityName) {
    case "BALL_ENDMILL":
      return "ball";
    case "BULLNOSE_ENDMILL":
      return "bullnose";
    case "FACEMILL":
      return "face";
    case "TWIST_DRILL":
    case "DRILL":
    case "CENTER_DRILL":
      return "drill";
    case "CHAMFERING_TOOL":
    case "COUNTERSINK":
      return "vbit";
    default:
      return "flat";
  }
}

function extractToolDimension(
  dimId: number,
  byId: Map<number, StepEntityRecord>,
): { diameter?: number | undefined; fluteLength?: number | undefined; cornerRadius?: number | undefined } {
  const ent = byId.get(dimId);
  if (!ent || ent.name !== "TOOL_DIMENSION") return {};
  const diameter = parseNumberArg(ent.argList[0]);
  const fluteLength = parseNumberArg(ent.argList[3]);
  const cornerRadius = parseNumberArg(ent.argList[4]);
  return { diameter, fluteLength, cornerRadius };
}

function extractTools(
  ordered: StepEntityRecord[],
  byId: Map<number, StepEntityRecord>,
): {
  tools: Record<number, StepNcMachiningTool>;
  toolEntityToId: Map<number, number>;
} {
  const tools: Record<number, StepNcMachiningTool> = {};
  const toolEntityToId = new Map<number, number>();
  let nextToolId = 1;

  const registerTool = (
    primaryEnt: StepEntityRecord,
    bodyEnt: StepEntityRecord | undefined,
    dimEntId: number | undefined,
  ): void => {
    if (toolEntityToId.has(primaryEnt.id)) return;

    const toolType = mapToolType(bodyEnt?.name ?? primaryEnt.name);
    let diameter: number | undefined;
    let fluteLength: number | undefined;
    let cornerRadius: number | undefined;

    const candidateDimIds: number[] = [];
    if (dimEntId !== undefined) candidateDimIds.push(dimEntId);
    if (bodyEnt) {
      for (const r of extractRefIds(bodyEnt.args)) candidateDimIds.push(r);
    }
    for (const r of extractRefIds(primaryEnt.args)) candidateDimIds.push(r);

    for (const cid of candidateDimIds) {
      const dim = extractToolDimension(cid, byId);
      if (dim.diameter !== undefined && dim.diameter > 0 && diameter === undefined) {
        diameter = dim.diameter;
      }
      if (dim.fluteLength !== undefined && dim.fluteLength > 0 && fluteLength === undefined) {
        fluteLength = dim.fluteLength;
      }
      if (dim.cornerRadius !== undefined && dim.cornerRadius > 0 && cornerRadius === undefined) {
        cornerRadius = dim.cornerRadius;
      }
    }

    if (diameter === undefined) {
      const nums: number[] = [];
      for (const a of primaryEnt.argList) {
        const v = parseNumberArg(a);
        if (v !== undefined && v > 0) nums.push(v);
      }
      if (bodyEnt) {
        for (const a of bodyEnt.argList) {
          const v = parseNumberArg(a);
          if (v !== undefined && v > 0) nums.push(v);
        }
      }
      diameter = nums.find((n) => n >= 0.2 && n <= 200) ?? nums[0] ?? 10;
    }

    if (fluteLength === undefined) {
      const overallLen = parseNumberArg(primaryEnt.argList[3]);
      fluteLength = overallLen !== undefined && overallLen > 0 ? overallLen : Math.max(20, diameter * 2.5);
    }

    const explicitName =
      parseStringLiteral(primaryEnt.argList[0]) ??
      (bodyEnt ? parseStringLiteral(bodyEnt.argList[0]) : undefined) ??
      `T${nextToolId} ${bodyEnt?.name ?? primaryEnt.name}`;

    const toolId = nextToolId++;
    const tool: StepNcMachiningTool = {
      id: toolId,
      name: explicitName,
      type: toolType,
      diameter,
      fluteLength,
      ...(cornerRadius !== undefined ? { cornerRadius } : {}),
    };
    tools[toolId] = tool;
    toolEntityToId.set(primaryEnt.id, toolId);
    if (bodyEnt) toolEntityToId.set(bodyEnt.id, toolId);
  };

  // Pass 1: MILLING_CUTTING_TOOL wrappers
  for (const ent of ordered) {
    if (ent.name !== "MILLING_CUTTING_TOOL") continue;
    const refs = extractRefIds(ent.args);
    let bodyEnt: StepEntityRecord | undefined;
    let dimId: number | undefined;
    for (const r of refs) {
      const target = byId.get(r);
      if (!target) continue;
      if (target.name === "TOOL_DIMENSION" && dimId === undefined) dimId = target.id;
      else if (TOOL_ENTITY_NAMES.has(target.name) && bodyEnt === undefined) bodyEnt = target;
    }
    registerTool(ent, bodyEnt, dimId);
  }

  // Pass 2: Standalone tool bodies not claimed by a MILLING_CUTTING_TOOL
  for (const ent of ordered) {
    if (!TOOL_ENTITY_NAMES.has(ent.name) || ent.name === "MILLING_CUTTING_TOOL") continue;
    if (toolEntityToId.has(ent.id)) continue;
    registerTool(ent, ent, undefined);
  }

  if (Object.keys(tools).length === 0) {
    tools[1] = {
      id: 1,
      name: "T1 STEP-NC Endmill",
      type: "flat",
      diameter: 10,
      fluteLength: 25,
    };
  }

  return { tools, toolEntityToId };
}

interface RawBlockInfo {
  placement: Placement3D;
  size: Vec3;
  material?: string | undefined;
}

function extractBlockAndMaterial(
  ordered: StepEntityRecord[],
  byId: Map<number, StepEntityRecord>,
): { block?: RawBlockInfo | undefined; material?: string | undefined; workpieceName?: string | undefined } {
  let material: string | undefined;
  let workpieceName: string | undefined;
  let preferredBlockId: number | undefined;

  for (const ent of ordered) {
    if (ent.name !== "WORKPIECE") continue;
    workpieceName ??= parseStringLiteral(ent.argList[0]);
    const matRef = parseSingleRefId(ent.argList[1]);
    if (matRef !== undefined) {
      const matEnt = byId.get(matRef);
      if (matEnt?.name === "MATERIAL") {
        material ??= parseStringLiteral(matEnt.argList[1]) ?? parseStringLiteral(matEnt.argList[0]);
      }
    } else {
      material ??= parseStringLiteral(ent.argList[1]);
    }

    for (const idx of [3, 5, 4]) {
      const ref = parseSingleRefId(ent.argList[idx]);
      if (ref !== undefined && byId.get(ref)?.name === "BLOCK") {
        preferredBlockId ??= ref;
        break;
      }
    }
  }

  const blockEnt =
    (preferredBlockId !== undefined ? byId.get(preferredBlockId) : undefined) ??
    ordered.find((e) => e.name === "BLOCK");

  if (!blockEnt) {
    return { material, workpieceName };
  }

  const placeRef = parseSingleRefId(blockEnt.argList[1]) ?? extractRefIds(blockEnt.args)[0];
  const placement = resolvePlacement(placeRef, byId);
  const nums: number[] = [];
  for (const a of blockEnt.argList) {
    const v = parseNumberArg(a);
    if (v !== undefined) nums.push(Math.abs(v));
  }
  if (nums.length < 3) {
    return { material, workpieceName };
  }

  return {
    block: {
      placement,
      size: [nums[0]!, nums[1]!, nums[2]!],
      material,
    },
    material,
    workpieceName,
  };
}

function buildStockFromBlock(block: RawBlockInfo, segments: readonly StepNcMachiningSegment[]): StepNcMachiningStock {
  const [sx, sy, sz] = block.size;
  const oz = block.placement.origin[2];

  // Determine whether Z extends upward [0, +sz] (ISO 10303-42 standard) or downward [-sz, 0]
  // when block placement origin is at z >= 0 and cuts enter below origin Z.
  let minLocalZ = 0;
  let maxLocalZ = sz;
  if (oz >= -1e-6) {
    let hasCutBelowOrigin = false;
    let hasCutAboveOrigin = false;
    for (const seg of segments) {
      if (seg.kind === "rapid") continue;
      if (seg.kind === "plunge") {
        // Plunge starts at clearance safeZ above stock; only its target end Z enters material.
        if (seg.end[2] < oz - 1e-4) hasCutBelowOrigin = true;
        if (seg.end[2] > oz + 1e-4) hasCutAboveOrigin = true;
        continue;
      }
      const segMinZ = Math.min(seg.start[2], seg.end[2]);
      const segMaxZ = Math.max(seg.start[2], seg.end[2]);
      if (segMinZ < oz - 1e-4) hasCutBelowOrigin = true;
      if (segMaxZ > oz + 1e-4) hasCutAboveOrigin = true;
    }
    if (hasCutBelowOrigin && !hasCutAboveOrigin) {
      minLocalZ = -sz;
      maxLocalZ = 0;
    }
  }

  const corners: Vec3[] = [
    transformPoint(block.placement, [0, 0, minLocalZ]),
    transformPoint(block.placement, [sx, 0, minLocalZ]),
    transformPoint(block.placement, [0, sy, minLocalZ]),
    transformPoint(block.placement, [sx, sy, minLocalZ]),
    transformPoint(block.placement, [0, 0, maxLocalZ]),
    transformPoint(block.placement, [sx, 0, maxLocalZ]),
    transformPoint(block.placement, [0, sy, maxLocalZ]),
    transformPoint(block.placement, [sx, sy, maxLocalZ]),
  ];

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const c of corners) {
    if (c[0] < minX) minX = c[0];
    if (c[1] < minY) minY = c[1];
    if (c[2] < minZ) minZ = c[2];
    if (c[0] > maxX) maxX = c[0];
    if (c[1] > maxY) maxY = c[1];
    if (c[2] > maxZ) maxZ = c[2];
  }

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    ...(block.material !== undefined ? { material: block.material } : {}),
  };
}

function inferStockFromSegments(
  segments: readonly StepNcMachiningSegment[],
  tools: Readonly<Record<number, StepNcMachiningTool>>,
  marginMm: number,
  material?: string | undefined,
): StepNcMachiningStock {
  if (segments.length === 0) {
    return {
      min: [-50, -50, -20],
      max: [50, 50, 0],
      ...(material !== undefined ? { material } : {}),
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let maxRadius = 3;
  let lowestCutZ = Infinity;
  let highestCutZ = -Infinity;

  const hasCuttingMoves = segments.some((s) => s.kind !== "rapid");

  for (const seg of segments) {
    if (hasCuttingMoves && seg.kind === "rapid") continue;
    const tool = tools[seg.toolId];
    const r = tool ? Math.max(0.25, tool.diameter * 0.5) : 3;
    if (r > maxRadius) maxRadius = r;

    const pts: readonly Vec3[] = seg.kind === "plunge" ? [seg.end] : [seg.start, seg.end];
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[2] < minZ) minZ = p[2];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
      if (p[2] > maxZ) maxZ = p[2];
    }

    if (seg.kind !== "rapid") {
      if (seg.kind === "plunge") {
        if (seg.end[2] < lowestCutZ) lowestCutZ = seg.end[2];
        if (seg.end[2] > highestCutZ) highestCutZ = seg.end[2];
      } else {
        if (seg.start[2] < lowestCutZ) lowestCutZ = seg.start[2];
        if (seg.end[2] < lowestCutZ) lowestCutZ = seg.end[2];
        if (seg.start[2] > highestCutZ) highestCutZ = seg.start[2];
        if (seg.end[2] > highestCutZ) highestCutZ = seg.end[2];
      }
    }
  }

  if (!Number.isFinite(minX)) {
    return {
      min: [-50, -50, -20],
      max: [50, 50, 0],
      ...(material !== undefined ? { material } : {}),
    };
  }

  const pad = marginMm + maxRadius;
  const stockTop = Number.isFinite(highestCutZ) ? Math.max(0, highestCutZ + 1.0) : Math.max(0, maxZ);
  const cutFloor = Number.isFinite(lowestCutZ) ? lowestCutZ : minZ;
  const stockDepth = Math.max(10, stockTop - cutFloor + 6.0);

  return {
    min: [minX - pad, minY - pad, stockTop - stockDepth],
    max: [maxX + pad, maxY + pad, stockTop],
    ...(material !== undefined ? { material } : {}),
  };
}

function collectFeatureProfileCurves(ordered: StepEntityRecord[], byId: Map<number, StepEntityRecord>): Set<number> {
  const featureCurveIds = new Set<number>();

  const walk = (id: number, visited = new Set<number>()): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const ent = byId.get(id);
    if (!ent) return;
    if (ent.name === "POLYLINE" || ent.name === "COMPOSITE_CURVE" || ent.name === "B_SPLINE_CURVE_WITH_KNOTS") {
      featureCurveIds.add(ent.id);
      return;
    }
    if (PROFILE_ENTITY_NAMES.has(ent.name) || FEATURE_ENTITY_NAMES.has(ent.name)) {
      for (const r of extractRefIds(ent.args)) walk(r, visited);
    }
  };

  for (const ent of ordered) {
    if (FEATURE_ENTITY_NAMES.has(ent.name) || PROFILE_ENTITY_NAMES.has(ent.name)) {
      walk(ent.id);
    }
  }
  return featureCurveIds;
}

function resolveOperationParams(
  opEnt: StepEntityRecord | undefined,
  byId: Map<number, StepEntityRecord>,
  toolEntityToId: Map<number, number>,
): ToolParams {
  let toolId = 1;
  let feedRate: number | undefined;
  let spindleRpm: number | undefined;

  if (!opEnt) return { toolId };

  const visited = new Set<number>();
  const inspect = (id: number, depth: number): void => {
    if (depth > 3 || visited.has(id)) return;
    visited.add(id);

    const mappedTool = toolEntityToId.get(id);
    if (mappedTool !== undefined) {
      toolId = mappedTool;
      return;
    }

    const ent = byId.get(id);
    if (!ent) return;
    if (ent.name === "MILLING_TECHNOLOGY" || ent.name === "TECHNOLOGY" || ent.name === "DRILLING_TECHNOLOGY") {
      const f = parseNumberArg(ent.argList[0]);
      const s = parseNumberArg(ent.argList[2]);
      if (f !== undefined && f > 0) feedRate = f;
      if (s !== undefined && s !== 0) spindleRpm = Math.abs(s);
      return;
    }

    for (const r of extractRefIds(ent.args)) {
      inspect(r, depth + 1);
    }
  };

  for (const r of extractRefIds(opEnt.args)) {
    inspect(r, 0);
  }

  return { toolId, feedRate, spindleRpm };
}

function resolveOperationCurveIds(opEnt: StepEntityRecord | undefined, byId: Map<number, StepEntityRecord>): number[] {
  if (!opEnt) return [];
  const curveIds: number[] = [];
  const visited = new Set<number>();

  const collect = (id: number, depth: number): void => {
    if (depth > 4 || visited.has(id)) return;
    visited.add(id);
    const ent = byId.get(id);
    if (!ent) return;

    if (
      ent.name === "POLYLINE" ||
      ent.name === "COMPOSITE_CURVE" ||
      ent.name === "B_SPLINE_CURVE" ||
      ent.name === "B_SPLINE_CURVE_WITH_KNOTS"
    ) {
      curveIds.push(ent.id);
      return;
    }

    if (
      ent.name === "TOOLPATH_LIST" ||
      ent.name === "TOOLPATH" ||
      ent.name === "CUTTER_LOCATION_TRAJECTORY" ||
      ent.name === "CUTTER_CONTACT_TRAJECTORY" ||
      ent.name === "AXIS_TRAJECTORY" ||
      ent.name === "PARAMETERISED_PATH" ||
      ent.name === "APPROACH_RETRACT_STRATEGY" ||
      ent.name === "FEEDSTOP"
    ) {
      for (const r of extractRefIds(ent.args)) collect(r, depth + 1);
      return;
    }

    if (depth === 0) {
      for (const r of extractRefIds(ent.args)) collect(r, 1);
    }
  };

  collect(opEnt.id, 0);
  return curveIds;
}

function resolveFeatureDepth(
  featureEnt: StepEntityRecord,
  placement: Placement3D,
  byId: Map<number, StepEntityRecord>,
): { topZ: number; floorZ: number; depth: number } {
  const topZ = placement.origin[2];
  const depthArg = featureEnt.argList[4];
  const planeZ = resolvePlaneZ(parseSingleRefId(depthArg), byId);
  if (planeZ !== undefined && planeZ < topZ - 1e-6) {
    return { topZ, floorZ: planeZ, depth: topZ - planeZ };
  }
  const lenVal = resolveLengthValue(depthArg, byId);
  if (lenVal !== undefined && Math.abs(lenVal) > 1e-6) {
    const d = Math.abs(lenVal);
    return { topZ, floorZ: topZ - d, depth: d };
  }
  return { topZ, floorZ: topZ - 5, depth: 5 };
}

function extractProfileDimensions(
  ent: StepEntityRecord,
  byId: Map<number, StepEntityRecord>,
): { placeRef?: number | undefined; lengths: number[] } {
  let placeRef: number | undefined;
  const lengths: number[] = [];
  for (const arg of ent.argList) {
    const ref = parseSingleRefId(arg);
    if (ref !== undefined) {
      const target = byId.get(ref);
      if (target && (target.name === "AXIS2_PLACEMENT_3D" || target.name === "AXIS2_PLACEMENT_2D")) {
        placeRef ??= ref;
        continue;
      }
    }
    const len = resolveLengthValue(arg, byId);
    if (len !== undefined && len > 0) {
      lengths.push(len);
    }
  }
  return { placeRef, lengths };
}

function extractLinearPathBounds(
  pathRef: number | undefined,
  byId: Map<number, StepEntityRecord>,
): { length?: number | undefined; dir?: Vec3 | undefined; origin?: Vec3 | undefined } {
  if (pathRef === undefined) return {};
  const ent = byId.get(pathRef);
  if (!ent) return {};
  if (ent.name === "LINEAR_PATH") {
    const { placeRef, lengths } = extractProfileDimensions(ent, byId);
    const placement = placeRef !== undefined ? resolvePlacement(placeRef, byId) : undefined;
    const dirRef = extractRefIds(ent.args).find((r) => byId.get(r)?.name === "DIRECTION");
    const dir = dirRef !== undefined ? resolveDirection(dirRef, byId) : undefined;
    return { length: lengths[0], dir, origin: placement?.origin };
  }
  if (ent.name === "LINEAR_PROFILE") {
    const { placeRef, lengths } = extractProfileDimensions(ent, byId);
    const placement = placeRef !== undefined ? resolvePlacement(placeRef, byId) : undefined;
    return { length: lengths[0], origin: placement?.origin };
  }
  return {};
}

class ToolpathBuilder {
  readonly segments: StepNcMachiningSegment[] = [];
  cursor: Vec3 = [0, 0, 15];

  emitPath(
    pts: readonly Vec3[],
    toolId: number,
    safeZ: number,
    opLabel: string,
    feedRate?: number,
    spindleRpm?: number,
    sourceLine?: number,
  ): void {
    if (pts.length === 0) return;
    const first = pts[0]!;
    const clearanceZ = Math.max(safeZ, first[2] + 5, this.cursor[2]);

    const pushSeg = (kind: StepNcSegmentKind, start: Vec3, end: Vec3): void => {
      if (
        Math.abs(start[0] - end[0]) < 1e-6 &&
        Math.abs(start[1] - end[1]) < 1e-6 &&
        Math.abs(start[2] - end[2]) < 1e-6
      ) {
        return;
      }
      this.segments.push({
        kind,
        start: [start[0], start[1], start[2]],
        end: [end[0], end[1], end[2]],
        toolId,
        ...(feedRate !== undefined ? { feedRate } : {}),
        ...(spindleRpm !== undefined ? { spindleRpm } : {}),
        opLabel,
        ...(sourceLine !== undefined ? { sourceLine } : {}),
      });
    };

    if (this.cursor[2] < clearanceZ - 1e-6) {
      const lifted: Vec3 = [this.cursor[0], this.cursor[1], clearanceZ];
      pushSeg("rapid", this.cursor, lifted);
      this.cursor = lifted;
    }

    const aboveStart: Vec3 = [first[0], first[1], clearanceZ];
    pushSeg("rapid", this.cursor, aboveStart);
    this.cursor = aboveStart;

    pushSeg("plunge", this.cursor, first);
    this.cursor = [first[0], first[1], first[2]];

    for (let i = 1; i < pts.length; i++) {
      const next = pts[i]!;
      pushSeg("cut", this.cursor, next);
      this.cursor = [next[0], next[1], next[2]];
    }
  }

  retract(safeZ: number, toolId: number, opLabel: string, sourceLine?: number): void {
    const targetZ = Math.max(safeZ, this.cursor[2] + 5);
    if (this.cursor[2] >= targetZ - 1e-6) return;
    const end: Vec3 = [this.cursor[0], this.cursor[1], targetZ];
    this.segments.push({
      kind: "rapid",
      start: [this.cursor[0], this.cursor[1], this.cursor[2]],
      end,
      toolId,
      opLabel,
      ...(sourceLine !== undefined ? { sourceLine } : {}),
    });
    this.cursor = end;
  }
}

function generateRasterZigZagPoints(
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
  z: number,
  stepover: number,
  placement: Placement3D,
): Vec3[] {
  const pts: Vec3[] = [];
  const effXMin = Math.min(xMin, xMax);
  const effXMax = Math.max(xMin, xMax);
  const effYMin = Math.min(yMin, yMax);
  const effYMax = Math.max(yMin, yMax);

  const ySpan = effYMax - effYMin;
  const rows = ySpan <= 1e-4 ? 1 : Math.max(2, Math.ceil(ySpan / Math.max(0.5, stepover)) + 1);

  for (let r = 0; r < rows; r++) {
    const t = rows === 1 ? 0.5 : r / (rows - 1);
    const y = effYMin + t * ySpan;
    const leftToRight = r % 2 === 0;
    const x0 = leftToRight ? effXMin : effXMax;
    const x1 = leftToRight ? effXMax : effXMin;
    pts.push(transformPoint(placement, [x0, y, z]));
    if (Math.abs(x1 - x0) > 1e-4) {
      pts.push(transformPoint(placement, [x1, y, z]));
    }
  }
  return pts;
}

function synthesizePlanarFace(
  builder: ToolpathBuilder,
  featureEnt: StepEntityRecord,
  placement: Placement3D,
  topZ: number,
  floorZ: number,
  tool: StepNcMachiningTool,
  params: ToolParams,
  safeZ: number,
  opLabel: string,
  stepOverRatio: number,
  stockBlock: RawBlockInfo | undefined,
  byId: Map<number, StepEntityRecord>,
): void {
  const course = extractLinearPathBounds(parseSingleRefId(featureEnt.argList[5]), byId);
  const removal = extractLinearPathBounds(parseSingleRefId(featureEnt.argList[6]), byId);

  let width = course.length;
  let length = removal.length;

  for (const r of extractRefIds(featureEnt.args)) {
    const sub = byId.get(r);
    if (sub?.name === "RECTANGULAR_CLOSED_PROFILE") {
      const dims = extractProfileDimensions(sub, byId);
      width ??= dims.lengths[0];
      length ??= dims.lengths[1];
    }
  }

  if (width === undefined || length === undefined) {
    const extraNums: number[] = [];
    for (let idx = 5; idx < featureEnt.argList.length; idx++) {
      const v = parseNumberArg(featureEnt.argList[idx]);
      if (v !== undefined && v > 0) extraNums.push(v);
    }
    if (extraNums.length >= 2) {
      width ??= extraNums[0];
      length ??= extraNums[1];
    }
  }

  let x0 = 0;
  let y0 = 0;
  let x1 = width ?? stockBlock?.size[0] ?? 80;
  let y1 = length ?? stockBlock?.size[1] ?? 60;

  if (stockBlock && width === undefined && length === undefined) {
    const ox = stockBlock.placement.origin[0] - placement.origin[0];
    const oy = stockBlock.placement.origin[1] - placement.origin[1];
    x0 = ox;
    y0 = oy;
    x1 = ox + stockBlock.size[0];
    y1 = oy + stockBlock.size[1];
  }

  const depth = Math.max(0.2, topZ - floorZ);
  const maxStepdown = Math.max(1.5, tool.diameter * 0.45);
  const zPasses = Math.max(1, Math.ceil(depth / maxStepdown));
  const stepover = Math.max(0.5, tool.diameter * stepOverRatio);

  for (let p = 1; p <= zPasses; p++) {
    const passLocalZ = -(depth * p) / zPasses;
    const pts = generateRasterZigZagPoints(x0, x1, y0, y1, passLocalZ, stepover, placement);
    builder.emitPath(pts, params.toolId, safeZ, opLabel, params.feedRate, params.spindleRpm, featureEnt.line);
  }
  builder.retract(safeZ, params.toolId, opLabel, featureEnt.line);
}

function synthesizePocket(
  builder: ToolpathBuilder,
  featureEnt: StepEntityRecord,
  placement: Placement3D,
  topZ: number,
  floorZ: number,
  tool: StepNcMachiningTool,
  params: ToolParams,
  safeZ: number,
  opLabel: string,
  stepOverRatio: number,
  stockBlock: RawBlockInfo | undefined,
  byId: Map<number, StepEntityRecord>,
): void {
  const boundaryRef = parseSingleRefId(featureEnt.argList[5]);
  const boundaryEnt = boundaryRef !== undefined ? byId.get(boundaryRef) : undefined;
  const toolRadius = Math.max(0.25, tool.diameter * 0.5);
  const depth = Math.max(0.2, topZ - floorZ);
  const maxStepdown = Math.max(1.5, tool.diameter * 0.5);
  const zPasses = Math.max(1, Math.ceil(depth / maxStepdown));
  const stepover = Math.max(0.5, tool.diameter * stepOverRatio);

  if (boundaryEnt?.name === "CIRCULAR_CLOSED_PROFILE") {
    const { placeRef: profPlaceRef, lengths } = extractProfileDimensions(boundaryEnt, byId);
    const featurePlaceRef = parseSingleRefId(featureEnt.argList[3]);
    const profilePlace = resolvePlacement(profPlaceRef, byId);
    const dia = lengths[0] ?? 30;
    const maxR = Math.max(0.5, dia * 0.5 - toolRadius);
    const sameOrigin =
      profPlaceRef === undefined ||
      profPlaceRef === featurePlaceRef ||
      (Math.abs(profilePlace.origin[0] - placement.origin[0]) < 1e-6 &&
        Math.abs(profilePlace.origin[1] - placement.origin[1]) < 1e-6);
    const cx = sameOrigin ? 0 : profilePlace.origin[0];
    const cy = sameOrigin ? 0 : profilePlace.origin[1];

    for (let p = 1; p <= zPasses; p++) {
      const localZ = -(depth * p) / zPasses;
      const pts: Vec3[] = [];
      const rings = Math.max(1, Math.ceil(maxR / stepover));
      const stepsPerRing = 20;
      for (let ring = 1; ring <= rings; ring++) {
        const r = (maxR * ring) / rings;
        for (let s = 0; s <= stepsPerRing; s++) {
          const ang = (2 * Math.PI * s) / stepsPerRing;
          pts.push(transformPoint(placement, [cx + r * Math.cos(ang), cy + r * Math.sin(ang), localZ]));
        }
      }
      builder.emitPath(pts, params.toolId, safeZ, opLabel, params.feedRate, params.spindleRpm, featureEnt.line);
    }
    builder.retract(safeZ, params.toolId, opLabel, featureEnt.line);
    return;
  }

  let width: number | undefined;
  let length: number | undefined;
  let localOffsetX = 0;
  let localOffsetY = 0;

  if (boundaryEnt?.name === "RECTANGULAR_CLOSED_PROFILE") {
    const { placeRef: profPlaceRef, lengths } = extractProfileDimensions(boundaryEnt, byId);
    const featurePlaceRef = parseSingleRefId(featureEnt.argList[3]);
    if (profPlaceRef !== undefined && profPlaceRef !== featurePlaceRef) {
      const profPlace = resolvePlacement(profPlaceRef, byId);
      const matchesFeatureOrigin =
        Math.abs(profPlace.origin[0] - placement.origin[0]) < 1e-6 &&
        Math.abs(profPlace.origin[1] - placement.origin[1]) < 1e-6;
      if (!matchesFeatureOrigin) {
        localOffsetX = profPlace.origin[0];
        localOffsetY = profPlace.origin[1];
      }
    }
    width = lengths[0];
    length = lengths[1];
  } else if (boundaryEnt?.name === "GENERAL_CLOSED_PROFILE") {
    const curveRef = parseSingleRefId(boundaryEnt.argList[1]) ?? extractRefIds(boundaryEnt.args)[1];
    if (curveRef !== undefined) {
      const polyPts = resolveCurvePoints(curveRef, byId);
      if (polyPts.length >= 3) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const pt of polyPts) {
          if (pt[0] < minX) minX = pt[0];
          if (pt[0] > maxX) maxX = pt[0];
          if (pt[1] < minY) minY = pt[1];
          if (pt[1] > maxY) maxY = pt[1];
        }
        localOffsetX = minX - placement.origin[0];
        localOffsetY = minY - placement.origin[1];
        width = maxX - minX;
        length = maxY - minY;
      }
    }
  }

  if (width === undefined || length === undefined) {
    const extraNums: number[] = [];
    for (let idx = 5; idx < featureEnt.argList.length; idx++) {
      const v = parseNumberArg(featureEnt.argList[idx]);
      if (v !== undefined && v > 0) extraNums.push(v);
    }
    width ??= extraNums[0] ?? 40;
    length ??= extraNums[1] ?? 30;
  }

  let x0 = localOffsetX;
  let y0 = localOffsetY;
  // If corner-placed pocket extends beyond stock max while centered fits inside stock, center it.
  if (stockBlock) {
    const sMinX = stockBlock.placement.origin[0];
    const sMinY = stockBlock.placement.origin[1];
    const sMaxX = sMinX + stockBlock.size[0];
    const sMaxY = sMinY + stockBlock.size[1];
    const wx0 = placement.origin[0] + x0;
    const wy0 = placement.origin[1] + y0;
    if (
      (wx0 + width > sMaxX + 1e-3 || wy0 + length > sMaxY + 1e-3) &&
      wx0 - width * 0.5 >= sMinX - 1e-3 &&
      wy0 - length * 0.5 >= sMinY - 1e-3
    ) {
      x0 -= width * 0.5;
      y0 -= length * 0.5;
    }
  }

  const insetX0 = x0 + Math.min(toolRadius, width * 0.45);
  const insetX1 = x0 + width - Math.min(toolRadius, width * 0.45);
  const insetY0 = y0 + Math.min(toolRadius, length * 0.45);
  const insetY1 = y0 + length - Math.min(toolRadius, length * 0.45);

  for (let p = 1; p <= zPasses; p++) {
    const localZ = -(depth * p) / zPasses;
    const pts = generateRasterZigZagPoints(insetX0, insetX1, insetY0, insetY1, localZ, stepover, placement);
    // Add perimeter finish contour at this Z depth
    pts.push(
      transformPoint(placement, [insetX0, insetY0, localZ]),
      transformPoint(placement, [insetX1, insetY0, localZ]),
      transformPoint(placement, [insetX1, insetY1, localZ]),
      transformPoint(placement, [insetX0, insetY1, localZ]),
      transformPoint(placement, [insetX0, insetY0, localZ]),
    );
    builder.emitPath(pts, params.toolId, safeZ, opLabel, params.feedRate, params.spindleRpm, featureEnt.line);
  }
  builder.retract(safeZ, params.toolId, opLabel, featureEnt.line);
}

function synthesizeRoundHole(
  builder: ToolpathBuilder,
  featureEnt: StepEntityRecord,
  placement: Placement3D,
  topZ: number,
  floorZ: number,
  tool: StepNcMachiningTool,
  params: ToolParams,
  safeZ: number,
  opLabel: string,
  byId: Map<number, StepEntityRecord>,
): void {
  const holeDia = resolveLengthValue(featureEnt.argList[5], byId) ?? tool.diameter;
  const depth = Math.max(0.2, topZ - floorZ);

  if (holeDia <= tool.diameter * 1.1 || tool.type === "drill") {
    const startPt = transformPoint(placement, [0, 0, 0]);
    const bottomPt = transformPoint(placement, [0, 0, -depth]);
    builder.emitPath(
      [startPt, bottomPt],
      params.toolId,
      safeZ,
      opLabel,
      params.feedRate,
      params.spindleRpm,
      featureEnt.line,
    );
    builder.retract(safeZ, params.toolId, opLabel, featureEnt.line);
    return;
  }

  // Helical bore milling + flat bottom cleanup circle
  const orbitR = Math.max(0.5, (holeDia - tool.diameter) * 0.5);
  const pitch = Math.max(1.0, tool.diameter * 0.35);
  const revolutions = Math.max(1, Math.ceil(depth / pitch));
  const stepsPerRev = 16;
  const totalSteps = revolutions * stepsPerRev;

  const pts: Vec3[] = [];
  for (let s = 0; s <= totalSteps; s++) {
    const t = s / totalSteps;
    const ang = 2 * Math.PI * revolutions * t;
    const localZ = -depth * t;
    pts.push(transformPoint(placement, [orbitR * Math.cos(ang), orbitR * Math.sin(ang), localZ]));
  }
  for (let s = 1; s <= stepsPerRev; s++) {
    const ang = (2 * Math.PI * s) / stepsPerRev;
    pts.push(transformPoint(placement, [orbitR * Math.cos(ang), orbitR * Math.sin(ang), -depth]));
  }

  builder.emitPath(pts, params.toolId, safeZ, opLabel, params.feedRate, params.spindleRpm, featureEnt.line);
  builder.retract(safeZ, params.toolId, opLabel, featureEnt.line);
}

function synthesizeSlot(
  builder: ToolpathBuilder,
  featureEnt: StepEntityRecord,
  placement: Placement3D,
  topZ: number,
  floorZ: number,
  tool: StepNcMachiningTool,
  params: ToolParams,
  safeZ: number,
  opLabel: string,
  stepOverRatio: number,
  byId: Map<number, StepEntityRecord>,
): void {
  const course = extractLinearPathBounds(parseSingleRefId(featureEnt.argList[5]), byId);
  const sweptRef = parseSingleRefId(featureEnt.argList[6]);
  const sweptEnt = sweptRef !== undefined ? byId.get(sweptRef) : undefined;

  let slotWidth = sweptEnt ? extractProfileDimensions(sweptEnt, byId).lengths[0] : undefined;
  let slotLength = course.length;

  if (slotLength === undefined || slotWidth === undefined) {
    const nums: number[] = [];
    for (let idx = 5; idx < featureEnt.argList.length; idx++) {
      const v = parseNumberArg(featureEnt.argList[idx]);
      if (v !== undefined && v > 0) nums.push(v);
    }
    slotLength ??= nums[0] ?? 40;
    slotWidth ??= nums[1] ?? tool.diameter;
  }

  const depth = Math.max(0.2, topZ - floorZ);
  const maxStepdown = Math.max(1.5, tool.diameter * 0.5);
  const zPasses = Math.max(1, Math.ceil(depth / maxStepdown));
  const dir = course.dir ?? [1, 0, 0];
  const perp: Vec3 = [-dir[1], dir[0], 0];
  const lateralHalf = Math.max(0, (slotWidth - tool.diameter) * 0.5);
  const stepover = Math.max(0.5, tool.diameter * stepOverRatio);

  for (let p = 1; p <= zPasses; p++) {
    const localZ = -(depth * p) / zPasses;
    const pts: Vec3[] = [];
    if (lateralHalf <= 0.25) {
      pts.push(transformPoint(placement, [0, 0, localZ]));
      pts.push(transformPoint(placement, [dir[0] * slotLength, dir[1] * slotLength, localZ]));
    } else {
      const rows = Math.max(2, Math.ceil((lateralHalf * 2) / stepover) + 1);
      for (let r = 0; r < rows; r++) {
        const lat = -lateralHalf + (2 * lateralHalf * r) / (rows - 1);
        const forward = r % 2 === 0;
        const s0 = forward ? 0 : slotLength;
        const s1 = forward ? slotLength : 0;
        pts.push(transformPoint(placement, [dir[0] * s0 + perp[0] * lat, dir[1] * s0 + perp[1] * lat, localZ]));
        pts.push(transformPoint(placement, [dir[0] * s1 + perp[0] * lat, dir[1] * s1 + perp[1] * lat, localZ]));
      }
    }
    builder.emitPath(pts, params.toolId, safeZ, opLabel, params.feedRate, params.spindleRpm, featureEnt.line);
  }
  builder.retract(safeZ, params.toolId, opLabel, featureEnt.line);
}

function collectOrderedWorkingsteps(
  ordered: StepEntityRecord[],
  byId: Map<number, StepEntityRecord>,
): StepEntityRecord[] {
  const result: StepEntityRecord[] = [];
  const seen = new Set<number>();

  const visitPlan = (planId: number, visitedPlans = new Set<number>()): void => {
    if (visitedPlans.has(planId)) return;
    visitedPlans.add(planId);
    const ent = byId.get(planId);
    if (!ent) return;
    if (ent.name === "MACHINING_WORKINGSTEP") {
      if (!seen.has(ent.id)) {
        seen.add(ent.id);
        result.push(ent);
      }
      return;
    }
    if (ent.name === "WORKPLAN") {
      for (const r of extractRefIds(ent.argList[1] ?? ent.args)) {
        visitPlan(r, visitedPlans);
      }
    }
  };

  for (const ent of ordered) {
    if (ent.name === "PROJECT") {
      const mainPlanRef = parseSingleRefId(ent.argList[1]);
      if (mainPlanRef !== undefined) visitPlan(mainPlanRef);
    }
  }
  for (const ent of ordered) {
    if (ent.name === "WORKPLAN") visitPlan(ent.id);
  }
  for (const ent of ordered) {
    if (ent.name === "MACHINING_WORKINGSTEP" && !seen.has(ent.id)) {
      seen.add(ent.id);
      result.push(ent);
    }
  }
  return result;
}

/**
 * Extracts a canonical STEP-NC (ISO 10303-238 / ISO 14649) machining program from STEP Part 21 text.
 * Supports explicit `CUTTER_LOCATION_TRAJECTORY` / `POLYLINE` toolpaths as well as 2.5D feature-based
 * workingsteps (`PLANAR_FACE`, `CLOSED_POCKET`, `ROUND_HOLE`, `SLOT`).
 */
export function extractStepNcMachiningProgram(
  stepText: string,
  options?: StepNcExtractionOptions,
): StepNcMachiningProgram {
  const defaultMargin = options?.defaultStockMarginMm ?? 8;
  const stepOverRatio = Math.min(0.95, Math.max(0.15, options?.stepOverRatio ?? 0.6));

  const { ordered, byId } = parseStepEntities(stepText);
  const { tools, toolEntityToId } = extractTools(ordered, byId);
  const { block, material, workpieceName } = extractBlockAndMaterial(ordered, byId);

  const projectEnt = ordered.find((e) => e.name === "PROJECT");
  const programName = parseStringLiteral(projectEnt?.argList[0]) ?? workpieceName ?? "STEP-NC Program";

  const featureProfileCurveIds = collectFeatureProfileCurves(ordered, byId);
  const consumedCurveIds = new Set<number>();
  const consumedOpIds = new Set<number>();

  const stockTopHint =
    block !== undefined
      ? block.placement.origin[2] < 0
        ? block.placement.origin[2] + block.size[2]
        : block.placement.origin[2]
      : 0;
  const defaultSafeZ = Math.max(15, stockTopHint + 10);

  const builder = new ToolpathBuilder();
  builder.cursor = [0, 0, defaultSafeZ];

  const workingsteps = collectOrderedWorkingsteps(ordered, byId);
  for (const ws of workingsteps) {
    const secplaneZ = resolvePlaneZ(parseSingleRefId(ws.argList[1]), byId);
    const safeZ = secplaneZ !== undefined ? Math.max(secplaneZ, stockTopHint + 2) : defaultSafeZ;

    const featureRef = parseSingleRefId(ws.argList[2]);
    const opRef = parseSingleRefId(ws.argList[3]);
    const featureEnt = featureRef !== undefined ? byId.get(featureRef) : undefined;
    const opEnt = opRef !== undefined ? byId.get(opRef) : undefined;
    if (opEnt) consumedOpIds.add(opEnt.id);

    const opLabel =
      parseStringLiteral(ws.argList[0]) ??
      (opEnt ? parseStringLiteral(opEnt.argList[0]) : undefined) ??
      (featureEnt ? parseStringLiteral(featureEnt.argList[0]) : undefined) ??
      "STEP-NC Workingstep";

    const params = resolveOperationParams(opEnt, byId, toolEntityToId);
    const tool = tools[params.toolId] ?? tools[1]!;

    const explicitCurveIds = resolveOperationCurveIds(opEnt, byId);
    if (explicitCurveIds.length > 0) {
      for (const cid of explicitCurveIds) {
        consumedCurveIds.add(cid);
        const pts = resolveCurvePoints(cid, byId);
        if (pts.length >= 2) {
          builder.emitPath(pts, params.toolId, safeZ, opLabel, params.feedRate, params.spindleRpm, ws.line);
        }
      }
      builder.retract(safeZ, params.toolId, opLabel, ws.line);
      continue;
    }

    if (featureEnt) {
      const placeRef = parseSingleRefId(featureEnt.argList[3]);
      const placement = resolvePlacement(placeRef, byId);
      const { topZ, floorZ } = resolveFeatureDepth(featureEnt, placement, byId);

      if (featureEnt.name === "PLANAR_FACE") {
        synthesizePlanarFace(
          builder,
          featureEnt,
          placement,
          topZ,
          floorZ,
          tool,
          params,
          safeZ,
          opLabel,
          stepOverRatio,
          block,
          byId,
        );
      } else if (featureEnt.name === "CLOSED_POCKET" || featureEnt.name === "OPEN_POCKET") {
        synthesizePocket(
          builder,
          featureEnt,
          placement,
          topZ,
          floorZ,
          tool,
          params,
          safeZ,
          opLabel,
          stepOverRatio,
          block,
          byId,
        );
      } else if (featureEnt.name === "ROUND_HOLE") {
        synthesizeRoundHole(builder, featureEnt, placement, topZ, floorZ, tool, params, safeZ, opLabel, byId);
      } else if (featureEnt.name === "SLOT") {
        synthesizeSlot(builder, featureEnt, placement, topZ, floorZ, tool, params, safeZ, opLabel, stepOverRatio, byId);
      } else if (FEATURE_ENTITY_NAMES.has(featureEnt.name)) {
        synthesizePocket(
          builder,
          featureEnt,
          placement,
          topZ,
          floorZ,
          tool,
          params,
          safeZ,
          opLabel,
          stepOverRatio,
          block,
          byId,
        );
      }
    }
  }

  // Process any standalone operations with explicit toolpaths not referenced by a workingstep
  for (const ent of ordered) {
    if (consumedOpIds.has(ent.id)) continue;
    const opCurves = resolveOperationCurveIds(ent, byId).filter(
      (cid) => !consumedCurveIds.has(cid) && !featureProfileCurveIds.has(cid),
    );
    if (opCurves.length === 0) continue;
    const params = resolveOperationParams(ent, byId, toolEntityToId);
    const opLabel = parseStringLiteral(ent.argList[0]) ?? "STEP-NC Operation";
    for (const cid of opCurves) {
      consumedCurveIds.add(cid);
      const pts = resolveCurvePoints(cid, byId);
      if (pts.length >= 2) {
        builder.emitPath(pts, params.toolId, defaultSafeZ, opLabel, params.feedRate, params.spindleRpm, ent.line);
      }
    }
    builder.retract(defaultSafeZ, params.toolId, opLabel, ent.line);
  }

  // Fallback for standalone CUTTER_LOCATION_TRAJECTORY / POLYLINE entities not bound to a workingstep
  for (const ent of ordered) {
    if (ent.name === "CUTTER_LOCATION_TRAJECTORY") {
      const opLabel = parseStringLiteral(ent.argList[0]) ?? "STEP-NC Trajectory";
      for (const cid of extractRefIds(ent.args)) {
        if (consumedCurveIds.has(cid) || featureProfileCurveIds.has(cid)) continue;
        const pts = resolveCurvePoints(cid, byId);
        if (pts.length >= 2) {
          consumedCurveIds.add(cid);
          builder.emitPath(pts, 1, defaultSafeZ, opLabel, undefined, undefined, ent.line);
        }
      }
    }
  }

  for (const ent of ordered) {
    if (ent.name !== "POLYLINE") continue;
    if (consumedCurveIds.has(ent.id) || featureProfileCurveIds.has(ent.id)) continue;
    const pts = resolveCurvePoints(ent.id, byId);
    if (pts.length >= 2) {
      consumedCurveIds.add(ent.id);
      const label = parseStringLiteral(ent.argList[0]) ?? "STEP-NC Polyline";
      builder.emitPath(pts, 1, defaultSafeZ, label, undefined, undefined, ent.line);
    }
  }

  const stock =
    block !== undefined
      ? buildStockFromBlock(block, builder.segments)
      : inferStockFromSegments(builder.segments, tools, defaultMargin, material);

  return {
    name: programName,
    format: "step-nc",
    units: "mm",
    stock,
    tools,
    segments: builder.segments,
  };
}
