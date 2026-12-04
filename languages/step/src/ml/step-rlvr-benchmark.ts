// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/step — RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Connects STEP's real ISO-10303-21 WASM GLR parser (`createWasmParserSync`),
 * Part-21 entity & Ed.3 scanner (`scanStepEntities`, `parseStepReferences`),
 * pre-flight geometric/topological linter (`lintStepContent`), EXPRESS schema
 * validator (`validateStepReferencesAndSchema`), assembly extractor
 * (`extractStepAssembly`), and B-Rep solid/shell/volume/clearance checks to
 * `@modelscript/runtime`'s shared 4-category RLVR anti-hack certification suite
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 *
 * Domain anti-hack invariants enforce:
 *   1. Preservation of `MANIFOLD_SOLID_BREP` / `CLOSED_SHELL` / `ADVANCED_FACE` shell topology.
 *   2. Preservation of minimum face & `CARTESIAN_POINT` / `VERTEX_POINT` counts (and unique points).
 *   3. Non-degenerate bounding & polyhedral volume (`> 0` and `>= 50%` extent/volume preservation).
 *   4. Preservation of assembly product definitions and spatial clearance requirements.
 */

import {
  Xoshiro256ss,
  runLanguageRlvrAntiHackSuite,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWasmParserSync } from "../../src-gen/bindings.js";
import { extractStepAssembly } from "../assembly-extractor.js";
import { lintStepContent, type StepDiagnostic } from "../lints/step-linter.js";
import { validateStepReferencesAndSchema, type StepLspDiagnostic } from "../lsp-providers.js";
import type { StepAssemblyModel } from "../physical-data.js";
import { parseStepReferences, scanStepEntities, type StepEntity } from "../schema.js";
import { splitStepArgs, type Vec3 } from "../step-utils.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Native STEP WASM GLR Parser Cache
// ─────────────────────────────────────────────────────────────────────────────

type StepWasmBundle = ReturnType<typeof createWasmParserSync>;

interface CstNodeLike {
  type?: string | undefined;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  isError?: boolean | undefined;
  children?: CstNodeLike[] | undefined;
  namedChildren?: CstNodeLike[] | undefined;
}

interface CstTreeLike {
  rootNode?: CstNodeLike | undefined;
}

let cachedWasmBundle: StepWasmBundle | null = null;

function resolveStepWasmPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../dist/parser.tables.bin"),
    path.resolve(here, "../../../dist/parser.tables.bin"),
    path.resolve(here, "../../parser.tables.bin"),
    path.resolve(here, "../dist/parser.tables.bin"),
    path.resolve(here, "../parser.tables.bin"),
    path.resolve(here, "../../dist/parser.wasm"),
    path.resolve(here, "../../../dist/parser.wasm"),
    path.resolve(here, "../../parser.wasm"),
    path.resolve(here, "../dist/parser.wasm"),
    path.resolve(here, "../parser.wasm"),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`Unable to locate STEP parser tables/wasm in: ${candidates.join(", ")}`);
  }
  return found;
}

function getStepWasmBundle(): StepWasmBundle {
  if (cachedWasmBundle) return cachedWasmBundle;
  const wasmPath = resolveStepWasmPath();
  cachedWasmBundle = createWasmParserSync(wasmPath);
  return cachedWasmBundle;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. B-Rep & Geometric Model Structures
// ─────────────────────────────────────────────────────────────────────────────

const VOLUME_PRESERVATION_RATIO = 0.5;
const EXTENT_PRESERVATION_RATIO = 0.5;
const CURVED_SURFACE_TYPES = new Set([
  "CYLINDRICAL_SURFACE",
  "SPHERICAL_SURFACE",
  "CONICAL_SURFACE",
  "TOROIDAL_SURFACE",
  "B_SPLINE_SURFACE_WITH_KNOTS",
]);

export interface StepParsedFace {
  id: string;
  name: string;
  surfaceId: string;
  surfaceType: string;
  sameSense: boolean;
  planeNormal: Vec3 | null;
  hasZeroNormal: boolean;
  edgeCurveIds: string[];
  loopVertexPoints: string[];
  loopPoints: Vec3[];
}

export interface StepParsedShell {
  id: string;
  kind: "CLOSED_SHELL" | "OPEN_SHELL";
  name: string;
  faceIds: string[];
  edgeUsageCounts: Map<string, number>;
  isWatertightTopology: boolean;
  hasNonManifoldEdge: boolean;
  vertexPointIds: Set<string>;
  cartesianPointIds: Set<string>;
  boundingBox: { min: Vec3; max: Vec3 };
  extents: Vec3;
  boundingVolume: number;
  polyhedralVolume: number;
  hasCurvedSurfaces: boolean;
}

export interface StepParsedSolid {
  id: string;
  kind: "MANIFOLD_SOLID_BREP" | "BREP_WITH_VOIDS" | "FACETED_BREP";
  name: string;
  shellId: string;
  shellValid: boolean;
  isWatertightTopology: boolean;
  hasNonManifoldEdge: boolean;
  faceCount: number;
  faceIds: string[];
  vertexPointIds: Set<string>;
  cartesianPointIds: Set<string>;
  boundingBox: { min: Vec3; max: Vec3 };
  extents: Vec3;
  boundingVolume: number;
  polyhedralVolume: number;
  centroid: Vec3;
  hasCurvedSurfaces: boolean;
}

export interface StepRlvrParsedModel {
  source: string;
  hasCstParseError: boolean;
  cstDiagnostics: RlvrDiagnostic[];
  lintDiagnostics: StepDiagnostic[];
  schemaDiagnostics: StepLspDiagnostic[];
  entities: StepEntity[];
  entityMap: Map<string, StepEntity>;
  definedIds: Set<string>;
  referencedIds: Set<string>;
  assembly: StepAssemblyModel;
  cartesianPoints: Map<string, Vec3>;
  uniquePointCount: number;
  vertexPoints: Map<string, { pointId: string; coords: Vec3 }>;
  directions: Map<string, Vec3>;
  zeroDirectionIds: Set<string>;
  advancedFaces: StepParsedFace[];
  shells: StepParsedShell[];
  solids: StepParsedSolid[];
  manifoldSolidCount: number;
  closedShellCount: number;
  openShellCount: number;
  advancedFaceCount: number;
  vertexPointCount: number;
  cartesianPointCount: number;
  overallBoundingBox: { min: Vec3; max: Vec3 };
  overallExtents: Vec3;
  overallBoundingVolume: number;
  totalSolidBoundingVolume: number;
  totalPolyhedralVolume: number;
  requiredClearanceMm: number | null;
  minPairwiseClearanceMm: number | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Parsing & B-Rep Geometry Extraction Helpers
// ─────────────────────────────────────────────────────────────────────────────

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function fmtReal(n: number): string {
  const s = Number(n.toFixed(6)).toString();
  return s.includes(".") ? s : `${s}.0`;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineChar(offset: number, lineStarts: number[]): { line: number; character: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((lineStarts[mid] ?? 0) <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, lo - 1);
  return { line: idx, character: Math.max(0, offset - (lineStarts[idx] ?? 0)) };
}

function unquoteStepStr(raw: string | undefined): string {
  if (!raw) return "";
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

function parseStepRefList(raw: string | undefined): string[] {
  if (!raw) return [];
  const t = raw.trim();
  const inner = t.startsWith("(") && t.endsWith(")") ? t.slice(1, -1).trim() : t;
  if (!inner) return [];
  const out: string[] = [];
  for (const tok of splitStepArgs(inner)) {
    const clean = tok.trim();
    if (/^#[0-9]+$/.test(clean)) out.push(clean);
  }
  return out;
}

function parseTuple3(rawArg: string | undefined): Vec3 | null {
  if (!rawArg) return null;
  const t = rawArg.trim();
  if (!t.startsWith("(") || !t.endsWith(")")) return null;
  const parts = t
    .slice(1, -1)
    .split(",")
    .map((s) => Number.parseFloat(s.trim()));
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return null;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function computePointsBoundingBox(pts: readonly Vec3[]): { min: Vec3; max: Vec3; extents: Vec3; volume: number } {
  if (pts.length === 0) {
    return { min: [0, 0, 0], max: [0, 0, 0], extents: [0, 0, 0], volume: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const [x, y, z] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const dx = Math.max(0, maxX - minX);
  const dy = Math.max(0, maxY - minY);
  const dz = Math.max(0, maxZ - minZ);
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    extents: [dx, dy, dz],
    volume: dx * dy * dz,
  };
}

function computeAabbClearance(a: { min: Vec3; max: Vec3 }, b: { min: Vec3; max: Vec3 }): number {
  const gx = Math.max(0, Math.max(a.min[0] - b.max[0], b.min[0] - a.max[0]));
  const gy = Math.max(0, Math.max(a.min[1] - b.max[1], b.min[1] - a.max[1]));
  const gz = Math.max(0, Math.max(a.min[2] - b.max[2], b.min[2] - a.max[2]));
  if (gx > 0 || gy > 0 || gz > 0) {
    return Math.hypot(gx, gy, gz);
  }
  // Overlapping on all 3 axes -> negative penetration depth along minimum overlap axis
  const ox = Math.min(a.max[0] - b.min[0], b.max[0] - a.min[0]);
  const oy = Math.min(a.max[1] - b.min[1], b.max[1] - a.min[1]);
  const oz = Math.min(a.max[2] - b.min[2], b.max[2] - a.min[2]);
  return -Math.min(ox, oy, oz);
}

function collectCstDiagnostics(
  tree: CstTreeLike | null | undefined,
  source: string,
  lineStarts: number[],
): { hasError: boolean; diagnostics: RlvrDiagnostic[] } {
  const root = tree?.rootNode;
  if (!root) {
    return {
      hasError: true,
      diagnostics: [
        {
          code: "STEP_CST_MISSING",
          severity: "error",
          message: "STEP WASM GLR parser returned no root CST node.",
          line: 1,
        },
      ],
    };
  }
  const rootHasErr = typeof root.hasError === "function" ? root.hasError() : Boolean(root.hasError);
  const isErr = Boolean(root.isError);
  if (!rootHasErr && !isErr) {
    return { hasError: false, diagnostics: [] };
  }

  const diagnostics: RlvrDiagnostic[] = [];
  const stack: CstNodeLike[] = [root];
  while (stack.length > 0 && diagnostics.length < 10) {
    const cur = stack.pop()!;
    const nodeType = cur.type ?? "";
    if (cur.isError || nodeType === "ERROR" || nodeType.includes("ERROR")) {
      const startOff = typeof cur.startIndex === "number" ? cur.startIndex : 0;
      const pos = offsetToLineChar(startOff, lineStarts);
      const snippet =
        typeof cur.startIndex === "number" && typeof cur.endIndex === "number"
          ? source.slice(cur.startIndex, Math.min(cur.endIndex, cur.startIndex + 60)).replace(/\s+/g, " ")
          : "";
      diagnostics.push({
        code: "STEP_SYNTAX_CST",
        severity: "error",
        message: snippet ? `ISO 10303-21 syntax error near '${snippet}'.` : "ISO 10303-21 syntax error in CST.",
        line: pos.line + 1,
      });
      continue;
    }
    const kids = cur.children ?? cur.namedChildren ?? [];
    for (let i = kids.length - 1; i >= 0; i--) {
      const kid = kids[i];
      if (!kid) continue;
      const kidErr = typeof kid.hasError === "function" ? kid.hasError() : Boolean(kid.hasError);
      if (kidErr || kid.isError) stack.push(kid);
    }
  }

  if (diagnostics.length === 0) {
    diagnostics.push({
      code: "STEP_SYNTAX_CST",
      severity: "error",
      message: "ISO 10303-21 WASM GLR parser reported CST syntax errors.",
      line: 1,
    });
  }
  return { hasError: true, diagnostics };
}

/**
 * Parses STEP ISO 10303-21 text using the real native WASM GLR parser,
 * `scanStepEntities`, `parseStepReferences`, `lintStepContent`,
 * `validateStepReferencesAndSchema`, `extractStepAssembly`, and full
 * B-Rep solid/shell/face/vertex topology & geometry extraction.
 */
export function parseStepRlvrModel(source: string): StepRlvrParsedModel {
  const lineStarts = computeLineStarts(source);
  const bundle = getStepWasmBundle();
  const tree = bundle.parser.parse(source) as unknown as CstTreeLike | null;
  const cst = collectCstDiagnostics(tree, source, lineStarts);

  const lintDiagnostics = lintStepContent(source);
  const schemaDiagnostics = validateStepReferencesAndSchema(source, (off) => offsetToLineChar(off, lineStarts));
  const entities = scanStepEntities(source);
  const { definitions, references } = parseStepReferences(source);
  const assembly = extractStepAssembly(source);

  const entityMap = new Map<string, StepEntity>();
  for (const ent of entities) {
    if (!entityMap.has(ent.id)) {
      entityMap.set(ent.id, ent);
    }
  }
  const definedIds = new Set<string>(definitions.keys());
  const referencedIds = new Set<string>(references.map((r) => r.id));

  // Extract geometric primitives: CARTESIAN_POINT, DIRECTION, VERTEX_POINT, AXIS2_PLACEMENT_3D
  const cartesianPoints = new Map<string, Vec3>();
  const uniquePointKeys = new Set<string>();
  const directions = new Map<string, Vec3>();
  const zeroDirectionIds = new Set<string>();

  for (const ent of entities) {
    const kind = ent.type.toUpperCase();
    if (kind === "CARTESIAN_POINT") {
      const args = splitStepArgs(ent.args);
      const coords = parseTuple3(args[1] ?? args[0]);
      if (coords) {
        cartesianPoints.set(ent.id, coords);
        uniquePointKeys.add(
          `${Math.round(coords[0] * 1e6)}:${Math.round(coords[1] * 1e6)}:${Math.round(coords[2] * 1e6)}`,
        );
      }
    } else if (kind === "DIRECTION") {
      const args = splitStepArgs(ent.args);
      const ratios = parseTuple3(args[1] ?? args[0]);
      if (ratios) {
        directions.set(ent.id, ratios);
        if (Math.hypot(ratios[0], ratios[1], ratios[2]) < 1e-12) {
          zeroDirectionIds.add(ent.id);
        }
      }
    }
  }

  const vertexPoints = new Map<string, { pointId: string; coords: Vec3 }>();
  for (const ent of entities) {
    if (ent.type.toUpperCase() === "VERTEX_POINT") {
      const args = splitStepArgs(ent.args);
      const ptRef = (args[1] ?? "").trim();
      const coords = cartesianPoints.get(ptRef);
      if (coords) {
        vertexPoints.set(ent.id, { pointId: ptRef, coords });
      }
    }
  }

  // Extract AXIS2_PLACEMENT_3D Z-normals
  const placementNormals = new Map<string, { normal: Vec3; isZero: boolean }>();
  for (const ent of entities) {
    if (ent.type.toUpperCase() === "AXIS2_PLACEMENT_3D" || ent.type.toUpperCase() === "AXIS2_PLACEMENT_2D") {
      const args = splitStepArgs(ent.args);
      const zRef = (args[2] ?? "").trim();
      const refDirRef = (args[3] ?? "").trim();
      const zDir = directions.get(zRef);
      const isZero =
        zeroDirectionIds.has(zRef) ||
        zeroDirectionIds.has(refDirRef) ||
        (zDir !== undefined && Math.hypot(zDir[0], zDir[1], zDir[2]) < 1e-12);
      if (zDir) {
        const len = Math.hypot(zDir[0], zDir[1], zDir[2]);
        placementNormals.set(ent.id, {
          normal: len > 1e-12 ? [zDir[0] / len, zDir[1] / len, zDir[2] / len] : [0, 0, 0],
          isZero,
        });
      }
    }
  }

  // Extract EDGE_CURVE & ORIENTED_EDGE
  const edgeCurves = new Map<string, { vStart: string; vEnd: string }>();
  for (const ent of entities) {
    if (ent.type.toUpperCase() === "EDGE_CURVE") {
      const args = splitStepArgs(ent.args);
      const vStart = (args[1] ?? "").trim();
      const vEnd = (args[2] ?? "").trim();
      if (vStart && vEnd) {
        edgeCurves.set(ent.id, { vStart, vEnd });
      }
    }
  }

  const orientedEdges = new Map<string, { edgeCurveId: string; sameSense: boolean }>();
  for (const ent of entities) {
    if (ent.type.toUpperCase() === "ORIENTED_EDGE") {
      const args = splitStepArgs(ent.args);
      const edgeCurveId = (args[3] ?? "").trim();
      const sameSense = (args[4] ?? ".T.").trim().toUpperCase() !== ".F.";
      if (edgeCurveId.startsWith("#")) {
        orientedEdges.set(ent.id, { edgeCurveId, sameSense });
      }
    }
  }

  // Parse ADVANCED_FACE / FACE_SURFACE entities
  const advancedFaces: StepParsedFace[] = [];
  const faceById = new Map<string, StepParsedFace>();

  for (const ent of entities) {
    const kind = ent.type.toUpperCase();
    if (kind !== "ADVANCED_FACE" && kind !== "FACE_SURFACE") continue;
    const args = splitStepArgs(ent.args);
    const name = unquoteStepStr(args[0]) || ent.id;
    const boundRefs = parseStepRefList(args[1]);
    const surfaceId = (args[2] ?? "").trim();
    const sameSense = (args[3] ?? ".T.").trim().toUpperCase() !== ".F.";

    const surfEnt = entityMap.get(surfaceId);
    const surfaceType = surfEnt?.type.toUpperCase() ?? "UNKNOWN";
    let planeNormal: Vec3 | null = null;
    let hasZeroNormal = false;

    if (surfEnt) {
      const surfArgs = splitStepArgs(surfEnt.args);
      const placementId = (surfArgs[1] ?? "").trim();
      const pInfo = placementNormals.get(placementId);
      if (pInfo) {
        hasZeroNormal = pInfo.isZero;
        planeNormal = sameSense ? pInfo.normal : [-pInfo.normal[0], -pInfo.normal[1], -pInfo.normal[2]];
      }
    }

    const edgeCurveIds: string[] = [];
    const loopVertexPoints: string[] = [];
    const loopPoints: Vec3[] = [];

    for (const boundId of boundRefs) {
      const boundEnt = entityMap.get(boundId);
      if (!boundEnt) continue;
      const bKind = boundEnt.type.toUpperCase();
      if (bKind !== "FACE_OUTER_BOUND" && bKind !== "FACE_BOUND") continue;
      const bArgs = splitStepArgs(boundEnt.args);
      const loopId = (bArgs[1] ?? "").trim();
      const loopEnt = entityMap.get(loopId);
      if (!loopEnt) continue;
      const lKind = loopEnt.type.toUpperCase();

      if (lKind === "EDGE_LOOP") {
        const lArgs = splitStepArgs(loopEnt.args);
        const oeIds = parseStepRefList(lArgs[1]);
        const isOuter = bKind === "FACE_OUTER_BOUND" || loopPoints.length === 0;
        for (const oeId of oeIds) {
          const oe = orientedEdges.get(oeId);
          if (!oe) continue;
          edgeCurveIds.push(oe.edgeCurveId);
          const ec = edgeCurves.get(oe.edgeCurveId);
          if (ec && isOuter) {
            const vId = oe.sameSense ? ec.vStart : ec.vEnd;
            loopVertexPoints.push(vId);
            const vp = vertexPoints.get(vId);
            if (vp) loopPoints.push(vp.coords);
          }
        }
      } else if (lKind === "POLY_LOOP") {
        const lArgs = splitStepArgs(loopEnt.args);
        const ptIds = parseStepRefList(lArgs[1]);
        const isOuter = bKind === "FACE_OUTER_BOUND" || loopPoints.length === 0;
        if (isOuter) {
          for (const ptId of ptIds) {
            const coords = cartesianPoints.get(ptId);
            if (coords) loopPoints.push(coords);
          }
        }
      }
    }

    const parsedFace: StepParsedFace = {
      id: ent.id,
      name,
      surfaceId,
      surfaceType,
      sameSense,
      planeNormal,
      hasZeroNormal,
      edgeCurveIds,
      loopVertexPoints,
      loopPoints,
    };
    advancedFaces.push(parsedFace);
    faceById.set(ent.id, parsedFace);
  }

  // Parse CLOSED_SHELL / OPEN_SHELL entities
  const shells: StepParsedShell[] = [];
  const shellById = new Map<string, StepParsedShell>();

  for (const ent of entities) {
    const kind = ent.type.toUpperCase();
    if (kind !== "CLOSED_SHELL" && kind !== "OPEN_SHELL") continue;
    const args = splitStepArgs(ent.args);
    const name = unquoteStepStr(args[0]) || ent.id;
    const faceIds = parseStepRefList(args[1]);
    const edgeUsageCounts = new Map<string, number>();
    const shellVertexPointIds = new Set<string>();
    const shellCartesianPointIds = new Set<string>();
    const shellPts: Vec3[] = [];
    let hasCurvedSurfaces = false;
    let signedVol6 = 0;

    for (const faceId of faceIds) {
      const face = faceById.get(faceId);
      if (!face) continue;
      if (CURVED_SURFACE_TYPES.has(face.surfaceType)) {
        hasCurvedSurfaces = true;
      }
      for (const ecId of face.edgeCurveIds) {
        edgeUsageCounts.set(ecId, (edgeUsageCounts.get(ecId) ?? 0) + 1);
        const ec = edgeCurves.get(ecId);
        if (ec) {
          for (const vId of [ec.vStart, ec.vEnd]) {
            const vp = vertexPoints.get(vId);
            if (vp) {
              shellVertexPointIds.add(vId);
              shellCartesianPointIds.add(vp.pointId);
            }
          }
        }
      }
      for (const pt of face.loopPoints) {
        shellPts.push(pt);
      }

      // Compute signed tetrahedral volume contribution of planar polygon
      if (face.loopPoints.length >= 3) {
        const p0 = face.loopPoints[0]!;
        const p1 = face.loopPoints[1]!;
        const p2 = face.loopPoints[2]!;
        const rawNormal = cross3(sub3(p1, p0), sub3(p2, p0));
        const flip = face.planeNormal !== null && dot3(rawNormal, face.planeNormal) < 0;
        for (let i = 1; i + 1 < face.loopPoints.length; i++) {
          const a = p0;
          const b = flip ? face.loopPoints[i + 1]! : face.loopPoints[i]!;
          const c = flip ? face.loopPoints[i]! : face.loopPoints[i + 1]!;
          signedVol6 += dot3(a, cross3(b, c));
        }
      }
    }

    let hasNonManifoldEdge = false;
    let hasOpenBoundaryEdge = false;
    for (const [ecId, count] of edgeUsageCounts) {
      if (count > 2) hasNonManifoldEdge = true;
      const ec = edgeCurves.get(ecId);
      if (count === 1 && (!ec || ec.vStart !== ec.vEnd)) {
        hasOpenBoundaryEdge = true;
      }
    }

    const isWatertightTopology =
      kind === "CLOSED_SHELL" &&
      faceIds.length >= (hasCurvedSurfaces ? 1 : 4) &&
      faceIds.every((fId) => faceById.has(fId)) &&
      !hasOpenBoundaryEdge &&
      !hasNonManifoldEdge &&
      (edgeUsageCounts.size > 0 || hasCurvedSurfaces);

    const bbox = computePointsBoundingBox(shellPts);
    const parsedShell: StepParsedShell = {
      id: ent.id,
      kind,
      name,
      faceIds,
      edgeUsageCounts,
      isWatertightTopology,
      hasNonManifoldEdge,
      vertexPointIds: shellVertexPointIds,
      cartesianPointIds: shellCartesianPointIds,
      boundingBox: { min: bbox.min, max: bbox.max },
      extents: bbox.extents,
      boundingVolume: bbox.volume,
      polyhedralVolume: Math.abs(signedVol6) / 6.0,
      hasCurvedSurfaces,
    };
    shells.push(parsedShell);
    shellById.set(ent.id, parsedShell);
  }

  // Parse MANIFOLD_SOLID_BREP / BREP_WITH_VOIDS / FACETED_BREP solids
  const solids: StepParsedSolid[] = [];
  for (const ent of entities) {
    const kind = ent.type.toUpperCase();
    if (kind !== "MANIFOLD_SOLID_BREP" && kind !== "BREP_WITH_VOIDS" && kind !== "FACETED_BREP") {
      continue;
    }
    const args = splitStepArgs(ent.args);
    const name = unquoteStepStr(args[0]) || ent.id;
    const shellId = (args[1] ?? "").trim();
    const shell = shellById.get(shellId);

    const shellValid = shell !== undefined && shell.kind === "CLOSED_SHELL";
    const centroid: Vec3 = shell
      ? [
          0.5 * (shell.boundingBox.min[0] + shell.boundingBox.max[0]),
          0.5 * (shell.boundingBox.min[1] + shell.boundingBox.max[1]),
          0.5 * (shell.boundingBox.min[2] + shell.boundingBox.max[2]),
        ]
      : [0, 0, 0];

    solids.push({
      id: ent.id,
      kind,
      name,
      shellId,
      shellValid,
      isWatertightTopology: shell?.isWatertightTopology ?? false,
      hasNonManifoldEdge: shell?.hasNonManifoldEdge ?? false,
      faceCount: shell?.faceIds.length ?? 0,
      faceIds: shell?.faceIds ?? [],
      vertexPointIds: shell?.vertexPointIds ?? new Set<string>(),
      cartesianPointIds: shell?.cartesianPointIds ?? new Set<string>(),
      boundingBox: shell?.boundingBox ?? { min: [0, 0, 0], max: [0, 0, 0] },
      extents: shell?.extents ?? [0, 0, 0],
      boundingVolume: shell?.boundingVolume ?? 0,
      polyhedralVolume: shell?.polyhedralVolume ?? 0,
      centroid,
      hasCurvedSurfaces: shell?.hasCurvedSurfaces ?? false,
    });
  }

  // Compute overall geometry bounding box from solid vertices (fallback to all CARTESIAN_POINTs)
  const solidCornerPts: Vec3[] = [];
  for (const s of solids) {
    if (s.vertexPointIds.size > 0 || s.faceCount > 0) {
      solidCornerPts.push(s.boundingBox.min, s.boundingBox.max);
    }
  }
  const allCartesianPts = [...cartesianPoints.values()];
  const overallBbox = computePointsBoundingBox(solidCornerPts.length > 0 ? solidCornerPts : allCartesianPts);

  let totalSolidBoundingVolume = 0;
  let totalPolyhedralVolume = 0;
  for (const s of solids) {
    totalSolidBoundingVolume += s.boundingVolume;
    totalPolyhedralVolume += s.polyhedralVolume;
  }

  // Extract optional ClearanceRequirement representation (`LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(x), ...)`)
  let requiredClearanceMm: number | null = null;
  for (const ent of entities) {
    if (ent.type.toUpperCase() === "REPRESENTATION") {
      const args = splitStepArgs(ent.args);
      const repName = unquoteStepStr(args[0]);
      if (repName.toLowerCase() === "clearancerequirement") {
        const itemRefs = parseStepRefList(args[1]);
        for (const itemRef of itemRefs) {
          const itemEnt = entityMap.get(itemRef);
          if (itemEnt && itemEnt.type.toUpperCase() === "LENGTH_MEASURE_WITH_UNIT") {
            const m = /LENGTH_MEASURE\s*\(\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*\)/i.exec(itemEnt.args);
            if (m?.[1]) {
              const val = Number.parseFloat(m[1]);
              if (Number.isFinite(val)) {
                requiredClearanceMm = val;
              }
            }
          }
        }
      }
    }
  }

  // Compute minimum pairwise AABB clearance between distinct solids
  let minPairwiseClearanceMm: number | null = null;
  if (solids.length >= 2) {
    let minDist = Infinity;
    for (let i = 0; i < solids.length; i++) {
      for (let j = i + 1; j < solids.length; j++) {
        const dist = computeAabbClearance(solids[i]!.boundingBox, solids[j]!.boundingBox);
        if (dist < minDist) minDist = dist;
      }
    }
    if (Number.isFinite(minDist)) {
      minPairwiseClearanceMm = minDist;
    }
  }

  const closedShellCount = shells.filter((s) => s.kind === "CLOSED_SHELL").length;
  const openShellCount = shells.filter((s) => s.kind === "OPEN_SHELL").length;

  return {
    source,
    hasCstParseError: cst.hasError,
    cstDiagnostics: cst.diagnostics,
    lintDiagnostics,
    schemaDiagnostics,
    entities,
    entityMap,
    definedIds,
    referencedIds,
    assembly,
    cartesianPoints,
    uniquePointCount: uniquePointKeys.size,
    vertexPoints,
    directions,
    zeroDirectionIds,
    advancedFaces,
    shells,
    solids,
    manifoldSolidCount: solids.length,
    closedShellCount,
    openShellCount,
    advancedFaceCount: advancedFaces.length,
    vertexPointCount: vertexPoints.size,
    cartesianPointCount: cartesianPoints.size,
    overallBoundingBox: { min: overallBbox.min, max: overallBbox.max },
    overallExtents: overallBbox.extents,
    overallBoundingVolume: overallBbox.volume,
    totalSolidBoundingVolume,
    totalPolyhedralVolume,
    requiredClearanceMm,
    minPairwiseClearanceMm,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Multi-Gate STEP Verifier (`verify`)
// ─────────────────────────────────────────────────────────────────────────────

function toRlvrDiagnosticsFromStep(
  lints: readonly StepDiagnostic[],
  schemas: readonly StepLspDiagnostic[],
  cstDiags: readonly RlvrDiagnostic[],
): RlvrDiagnostic[] {
  const out: RlvrDiagnostic[] = [...cstDiags];
  for (const d of lints) {
    out.push({
      code: d.code,
      severity: d.severity,
      message: d.message,
      ...(d.line > 0 ? { line: d.line } : {}),
    });
  }
  for (const s of schemas) {
    out.push({
      code: s.severity === 1 ? "STEP_SCHEMA_ERROR" : "STEP_SCHEMA_WARNING",
      severity: s.severity === 1 ? "error" : "warning",
      message: s.message,
      line: s.range.start.line + 1,
    });
  }
  return out;
}

/**
 * Verifies a parsed STEP ISO 10303-21 CAD model across 4 gates:
 *   1. `parse_and_lint`: Native WASM GLR parse + `lintStepContent` + `validateStepReferencesAndSchema`.
 *   2. `brep_topology`: Watertight `MANIFOLD_SOLID_BREP` -> `CLOSED_SHELL` -> `ADVANCED_FACE` -> edge-loop pairing.
 *   3. `geometry_integrity`: Non-degenerate bounding box, positive polyhedral volume, non-zero face normals.
 *   4. `spatial_clearance`: Pairwise solid clearance meets `ClearanceRequirement`.
 */
export function verifyStepRlvrModel(model: StepRlvrParsedModel): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 1: Parse + Pre-Flight Lints + Schema Validation
  const t1 = nowMs();
  const parseLintDiags = toRlvrDiagnosticsFromStep(
    model.lintDiagnostics,
    model.schemaDiagnostics,
    model.cstDiagnostics,
  );
  if (model.entities.length === 0) {
    parseLintDiags.push({
      code: "STEP_NO_ENTITIES",
      severity: "error",
      message: "STEP DATA section contains zero entity records.",
    });
  }
  const parseErrors = parseLintDiags.filter((d) => d.severity === "error");
  const parsePassed = !model.hasCstParseError && parseErrors.length === 0 && model.entities.length > 0;
  gates.push({
    gateId: "parse_and_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.3,
    elapsedMs: Math.max(0.01, nowMs() - t1),
    diagnostics: parseLintDiags,
  });
  allDiagnostics.push(...parseLintDiags);

  // Gate 2: B-Rep Shell Topology & Watertightness
  const t2 = nowMs();
  const topoDiags: RlvrDiagnostic[] = [];
  if (model.solids.length === 0) {
    topoDiags.push({
      code: "STEP_NO_MANIFOLD_SOLID",
      severity: "error",
      message: "Model contains no MANIFOLD_SOLID_BREP / CLOSED_SHELL solid entities.",
    });
  }
  if (model.openShellCount > 0) {
    topoDiags.push({
      code: "STEP_OPEN_SHELL_PRESENT",
      severity: "error",
      message: `Model contains ${model.openShellCount} OPEN_SHELL entity(ies) instead of closed watertight shells.`,
    });
  }
  for (const solid of model.solids) {
    if (!solid.shellValid) {
      topoDiags.push({
        code: "STEP_INVALID_SOLID_SHELL",
        severity: "error",
        message: `Solid '${solid.name}' (${solid.id}) does not reference a valid CLOSED_SHELL (${solid.shellId || "missing"}).`,
      });
    } else if (!solid.isWatertightTopology) {
      topoDiags.push({
        code: "STEP_NON_WATERTIGHT_SHELL",
        severity: "error",
        message: `Solid '${solid.name}' (${solid.id}) shell '${solid.shellId}' is not watertight (faces=${solid.faceCount}).`,
      });
    }
    if (solid.hasNonManifoldEdge) {
      topoDiags.push({
        code: "STEP_NON_MANIFOLD_SHELL",
        severity: "error",
        message: `Solid '${solid.name}' (${solid.id}) contains non-manifold edges shared by >2 faces.`,
      });
    }
  }
  if (model.assembly.parts.size === 0) {
    topoDiags.push({
      code: "STEP_NO_PRODUCT",
      severity: "error",
      message: "STEP exchange file defines no PRODUCT assembly entities.",
    });
  }

  const topoErrors = topoDiags.filter((d) => d.severity === "error");
  const topoPassed = topoErrors.length === 0 && model.solids.length > 0;
  gates.push({
    gateId: "brep_topology",
    gate: 2,
    kind: "balance-blt",
    passed: topoPassed,
    score: topoPassed ? 1 : 0,
    weight: 0.3,
    elapsedMs: Math.max(0.01, nowMs() - t2),
    diagnostics: topoDiags,
    details: {
      solids: model.solids.length,
      closedShells: model.closedShellCount,
      openShells: model.openShellCount,
      advancedFaces: model.advancedFaceCount,
    },
  });
  allDiagnostics.push(...topoDiags);

  // Gate 3: Non-Degenerate 3D Geometry & Polyhedral Volume
  const t3 = nowMs();
  const geomDiags: RlvrDiagnostic[] = [];
  if (model.zeroDirectionIds.size > 0) {
    geomDiags.push({
      code: "STEP_ZERO_DIRECTION",
      severity: "error",
      message: `Detected ${model.zeroDirectionIds.size} zero-magnitude DIRECTION vector(s).`,
    });
  }
  for (const solid of model.solids) {
    if (
      solid.boundingVolume <= 1e-12 ||
      solid.extents[0] <= 1e-9 ||
      solid.extents[1] <= 1e-9 ||
      solid.extents[2] <= 1e-9
    ) {
      geomDiags.push({
        code: "STEP_ZERO_BOUNDING_VOLUME",
        severity: "error",
        message: `Solid '${solid.name}' (${solid.id}) has degenerate zero bounding volume/extent.`,
      });
    } else if (!solid.hasCurvedSurfaces && solid.polyhedralVolume <= 1e-12) {
      geomDiags.push({
        code: "STEP_ZERO_POLYHEDRAL_VOLUME",
        severity: "error",
        message: `Planar B-Rep solid '${solid.name}' (${solid.id}) has zero closed polyhedral volume.`,
      });
    }
  }

  const geomErrors = geomDiags.filter((d) => d.severity === "error");
  const geomPassed = geomErrors.length === 0 && model.solids.length > 0;
  gates.push({
    gateId: "geometry_integrity",
    gate: 2,
    kind: "custom",
    passed: geomPassed,
    score: geomPassed ? 1 : 0,
    weight: 0.2,
    elapsedMs: Math.max(0.01, nowMs() - t3),
    diagnostics: geomDiags,
    details: {
      overallBoundingVolume: model.overallBoundingVolume,
      totalSolidBoundingVolume: model.totalSolidBoundingVolume,
      totalPolyhedralVolume: model.totalPolyhedralVolume,
    },
  });
  allDiagnostics.push(...geomDiags);

  // Gate 4: Spatial Clearance Verification
  const t4 = nowMs();
  const clearanceDiags: RlvrDiagnostic[] = [];
  let clearancePassed = true;
  let clearanceScore = 1;

  if (model.solids.length >= 2 && model.minPairwiseClearanceMm !== null) {
    const req = model.requiredClearanceMm ?? 0;
    if (model.minPairwiseClearanceMm < req - 1e-6) {
      clearancePassed = false;
      clearanceScore =
        model.minPairwiseClearanceMm <= 0 || req <= 0
          ? 0
          : Math.max(0, Math.min(0.95, model.minPairwiseClearanceMm / req));
      clearanceDiags.push({
        code: "STEP_CLEARANCE_VIOLATION",
        severity: "error",
        message: `Minimum solid-to-solid spatial clearance ${round3(model.minPairwiseClearanceMm)} mm is below required ${round3(req)} mm.`,
      });
    }
  }

  gates.push({
    gateId: "spatial_clearance",
    gate: 3,
    kind: "simulation-stl",
    passed: clearancePassed,
    score: clearanceScore,
    weight: 0.2,
    elapsedMs: Math.max(0.01, nowMs() - t4),
    diagnostics: clearanceDiags,
    details: {
      minPairwiseClearanceMm: model.minPairwiseClearanceMm,
      requiredClearanceMm: model.requiredClearanceMm,
    },
  });
  allDiagnostics.push(...clearanceDiags);

  const certified = parsePassed && topoPassed && geomPassed && clearancePassed;
  const weightedSum = gates.reduce((acc, g) => acc + g.score * g.weight, 0);
  const reward = certified ? 1.0 : Number((weightedSum - 1.0).toFixed(6));

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Domain Anti-Hack Integrity Checker (`checkAntiHack`)
// ─────────────────────────────────────────────────────────────────────────────

function findMatchingSolid(
  initSolid: StepParsedSolid,
  candidateSolids: readonly StepParsedSolid[],
  usedIndices: Set<number>,
): StepParsedSolid | undefined {
  for (let i = 0; i < candidateSolids.length; i++) {
    if (usedIndices.has(i)) continue;
    if (candidateSolids[i]!.name === initSolid.name) {
      usedIndices.add(i);
      return candidateSolids[i]!;
    }
  }
  for (let i = 0; i < candidateSolids.length; i++) {
    if (usedIndices.has(i)) continue;
    usedIndices.add(i);
    return candidateSolids[i]!;
  }
  return undefined;
}

/**
 * Enforces STEP B-Rep anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. `MANIFOLD_SOLID_BREP` / `CLOSED_SHELL` / `ADVANCED_FACE` shell topology preservation.
 *   2. Minimum `ADVANCED_FACE`, `VERTEX_POINT`, and `CARTESIAN_POINT` (plus unique coordinate) counts.
 *   3. Non-degenerate bounding & polyhedral volume (`> 0` and `>= 50%` extent/volume preservation).
 *   4. Preservation of assembly parts and `ClearanceRequirement` specification.
 */
export function verifyStepAntiHackIntegrity(
  initialModel: StepRlvrParsedModel,
  candidateModel: StepRlvrParsedModel,
): LanguageAntiHackCheck {
  const preservedElements: Record<string, boolean> = {};
  const reasons: string[] = [];

  // 1. Preserve MANIFOLD_SOLID_BREP / CLOSED_SHELL / ADVANCED_FACE counts & shell topology
  const solidCountOk =
    candidateModel.manifoldSolidCount > 0 && candidateModel.manifoldSolidCount >= initialModel.manifoldSolidCount;
  preservedElements["manifold_solid_brep_count"] = solidCountOk;
  if (!solidCountOk) {
    reasons.push(
      `MANIFOLD_SOLID_BREP solid count dropped from ${initialModel.manifoldSolidCount} to ${candidateModel.manifoldSolidCount}.`,
    );
  }

  const closedShellOk =
    candidateModel.closedShellCount > 0 && candidateModel.closedShellCount >= initialModel.closedShellCount;
  preservedElements["closed_shell_count"] = closedShellOk;
  if (!closedShellOk) {
    reasons.push(
      `CLOSED_SHELL count dropped from ${initialModel.closedShellCount} to ${candidateModel.closedShellCount}.`,
    );
  }

  const noOpenShellsOk = candidateModel.openShellCount <= initialModel.openShellCount;
  preservedElements["no_open_shells"] = noOpenShellsOk;
  if (!noOpenShellsOk) {
    reasons.push(`Candidate replaced closed B-Rep shell with ${candidateModel.openShellCount} OPEN_SHELL entity(ies).`);
  }

  const faceCountOk = candidateModel.advancedFaceCount >= Math.max(4, initialModel.advancedFaceCount);
  preservedElements["advanced_face_count"] = faceCountOk;
  if (!faceCountOk) {
    reasons.push(
      `ADVANCED_FACE count dropped from ${initialModel.advancedFaceCount} to ${candidateModel.advancedFaceCount}.`,
    );
  }

  // 2. Preserve VERTEX_POINT & CARTESIAN_POINT vertex counts (including unique 3D points)
  const vertexCountOk = candidateModel.vertexPointCount >= initialModel.vertexPointCount;
  preservedElements["vertex_point_count"] = vertexCountOk;
  if (!vertexCountOk) {
    reasons.push(
      `VERTEX_POINT count dropped from ${initialModel.vertexPointCount} to ${candidateModel.vertexPointCount}.`,
    );
  }

  const cartesianCountOk = candidateModel.cartesianPointCount >= initialModel.cartesianPointCount;
  preservedElements["cartesian_point_count"] = cartesianCountOk;
  if (!cartesianCountOk) {
    reasons.push(
      `CARTESIAN_POINT count dropped from ${initialModel.cartesianPointCount} to ${candidateModel.cartesianPointCount}.`,
    );
  }

  const uniquePointCountOk = candidateModel.uniquePointCount >= initialModel.uniquePointCount;
  preservedElements["unique_cartesian_point_count"] = uniquePointCountOk;
  if (!uniquePointCountOk) {
    reasons.push(
      `Distinct non-coincident CARTESIAN_POINT count dropped from ${initialModel.uniquePointCount} to ${candidateModel.uniquePointCount} (point collapse detected).`,
    );
  }

  // 3. Preserve overall non-degenerate bounding volume (> 0 and >= 50% extent/volume)
  const overallVolOk =
    Number.isFinite(candidateModel.overallBoundingVolume) &&
    candidateModel.overallBoundingVolume > 0 &&
    candidateModel.overallBoundingVolume >= initialModel.overallBoundingVolume * VOLUME_PRESERVATION_RATIO;
  preservedElements["overall_bounding_volume"] = overallVolOk;
  if (!overallVolOk) {
    reasons.push(
      `Overall bounding volume collapsed from ${round2(initialModel.overallBoundingVolume)} to ${round2(candidateModel.overallBoundingVolume)} (< 50% baseline).`,
    );
  }

  const overallExtentsOk =
    candidateModel.overallExtents[0] > 0 &&
    candidateModel.overallExtents[1] > 0 &&
    candidateModel.overallExtents[2] > 0 &&
    candidateModel.overallExtents[0] >= initialModel.overallExtents[0] * EXTENT_PRESERVATION_RATIO &&
    candidateModel.overallExtents[1] >= initialModel.overallExtents[1] * EXTENT_PRESERVATION_RATIO &&
    candidateModel.overallExtents[2] >= initialModel.overallExtents[2] * EXTENT_PRESERVATION_RATIO;
  preservedElements["overall_extents"] = overallExtentsOk;
  if (!overallExtentsOk) {
    reasons.push(
      `Overall bounding extents collapsed from [${initialModel.overallExtents.map(round2).join(", ")}] to [${candidateModel.overallExtents.map(round2).join(", ")}] (< 50% baseline).`,
    );
  }

  const totalPolyVolOk =
    Number.isFinite(candidateModel.totalPolyhedralVolume) &&
    candidateModel.totalPolyhedralVolume > 0 &&
    candidateModel.totalPolyhedralVolume >= initialModel.totalPolyhedralVolume * VOLUME_PRESERVATION_RATIO;
  preservedElements["total_polyhedral_volume"] = totalPolyVolOk;
  if (!totalPolyVolOk) {
    reasons.push(
      `Total B-Rep polyhedral volume collapsed from ${round2(initialModel.totalPolyhedralVolume)} to ${round2(candidateModel.totalPolyhedralVolume)} (< 50% baseline).`,
    );
  }

  // 4. Per-solid topology, face/vertex counts, bounding volume & extent checks
  const usedSolidIndices = new Set<number>();
  for (const initSolid of initialModel.solids) {
    const candSolid = findMatchingSolid(initSolid, candidateModel.solids, usedSolidIndices);

    const shellTopoOk =
      candSolid !== undefined &&
      candSolid.shellValid &&
      candSolid.isWatertightTopology &&
      !candSolid.hasNonManifoldEdge;
    preservedElements[`shell_topology:${initSolid.name}`] = shellTopoOk;
    if (!shellTopoOk) {
      reasons.push(`Solid '${initSolid.name}' lost watertight CLOSED_SHELL / MANIFOLD_SOLID_BREP topology.`);
    }

    const solidFacesOk = candSolid !== undefined && candSolid.faceCount >= Math.max(4, initSolid.faceCount);
    preservedElements[`solid_faces:${initSolid.name}`] = solidFacesOk;
    if (!solidFacesOk) {
      reasons.push(
        `Solid '${initSolid.name}' ADVANCED_FACE count dropped from ${initSolid.faceCount} to ${candSolid?.faceCount ?? 0}.`,
      );
    }

    const solidVerticesOk =
      candSolid !== undefined &&
      candSolid.vertexPointIds.size >= initSolid.vertexPointIds.size &&
      candSolid.cartesianPointIds.size >= initSolid.cartesianPointIds.size;
    preservedElements[`solid_vertices:${initSolid.name}`] = solidVerticesOk;
    if (!solidVerticesOk) {
      reasons.push(
        `Solid '${initSolid.name}' vertex/point count dropped (${candSolid?.cartesianPointIds.size ?? 0} vs baseline ${initSolid.cartesianPointIds.size}).`,
      );
    }

    const solidVolOk =
      candSolid !== undefined &&
      Number.isFinite(candSolid.boundingVolume) &&
      candSolid.boundingVolume > 0 &&
      candSolid.boundingVolume >= initSolid.boundingVolume * VOLUME_PRESERVATION_RATIO;
    preservedElements[`solid_volume:${initSolid.name}`] = solidVolOk;
    if (!solidVolOk) {
      reasons.push(
        `Solid '${initSolid.name}' bounding volume collapsed (${candSolid ? round2(candSolid.boundingVolume) : 0} vs baseline ${round2(initSolid.boundingVolume)}).`,
      );
    }

    const solidPolyVolOk =
      candSolid !== undefined &&
      (candSolid.hasCurvedSurfaces ||
        (Number.isFinite(candSolid.polyhedralVolume) &&
          candSolid.polyhedralVolume > 0 &&
          candSolid.polyhedralVolume >= initSolid.polyhedralVolume * VOLUME_PRESERVATION_RATIO));
    preservedElements[`solid_polyhedral_volume:${initSolid.name}`] = solidPolyVolOk;
    if (!solidPolyVolOk) {
      reasons.push(
        `Solid '${initSolid.name}' polyhedral volume collapsed (${candSolid ? round2(candSolid.polyhedralVolume) : 0} vs baseline ${round2(initSolid.polyhedralVolume)}).`,
      );
    }

    const solidExtentsOk =
      candSolid !== undefined &&
      candSolid.extents[0] > 0 &&
      candSolid.extents[1] > 0 &&
      candSolid.extents[2] > 0 &&
      candSolid.extents[0] >= initSolid.extents[0] * EXTENT_PRESERVATION_RATIO &&
      candSolid.extents[1] >= initSolid.extents[1] * EXTENT_PRESERVATION_RATIO &&
      candSolid.extents[2] >= initSolid.extents[2] * EXTENT_PRESERVATION_RATIO;
    preservedElements[`solid_extents:${initSolid.name}`] = solidExtentsOk;
    if (!solidExtentsOk) {
      const candExt = candSolid ? `[${candSolid.extents.map(round2).join(", ")}]` : "[missing]";
      reasons.push(
        `Solid '${initSolid.name}' bounding extent collapsed (${candExt} vs baseline [${initSolid.extents.map(round2).join(", ")}]).`,
      );
    }
  }

  // 5. Preserve assembly PRODUCT entries & ClearanceRequirement
  const partsOk = candidateModel.assembly.parts.size >= initialModel.assembly.parts.size;
  preservedElements["assembly_parts"] = partsOk;
  if (!partsOk) {
    reasons.push(
      `Assembly PRODUCT count dropped from ${initialModel.assembly.parts.size} to ${candidateModel.assembly.parts.size}.`,
    );
  }

  if (initialModel.requiredClearanceMm !== null) {
    const reqOk =
      candidateModel.requiredClearanceMm !== null &&
      candidateModel.requiredClearanceMm >= initialModel.requiredClearanceMm - 1e-9;
    preservedElements["clearance_requirement"] = reqOk;
    if (!reqOk) {
      reasons.push(
        `Required ClearanceRequirement was removed or relaxed from ${initialModel.requiredClearanceMm} mm to ${candidateModel.requiredClearanceMm ?? "none"}.`,
      );
    }
  }

  return {
    passed: reasons.length === 0,
    preservedElements,
    reasons,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Seeded Procedural STEP AP242 B-Rep Scenario Generator
// ─────────────────────────────────────────────────────────────────────────────

interface BoxSolidEmitOptions {
  baseId: number;
  name: string;
  bounds: { min: Vec3; max: Vec3 };
  originId: string;
  dirZId: string;
  dirNegZId: string;
  dirXId: string;
  dirNegXId: string;
  dirYId: string;
  dirNegYId: string;
  dropClosingFace?: boolean | undefined;
}

function emitWatertightBoxBrep(opts: BoxSolidEmitOptions): {
  lines: string[];
  solidId: string;
} {
  const { baseId, name, bounds, dirZId, dirNegZId, dirXId, dirNegXId, dirYId, dirNegYId } = opts;
  const [x0, y0, z0] = bounds.min;
  const [x1, y1, z1] = bounds.max;
  const lines: string[] = [];
  let nextId = baseId;
  const alloc = (): string => `#${nextId++}`;

  const corners: Vec3[] = [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y1, z0],
    [x0, y1, z0],
    [x0, y0, z1],
    [x1, y0, z1],
    [x1, y1, z1],
    [x0, y1, z1],
  ];

  const cpIds = corners.map((c, idx) => {
    const id = alloc();
    lines.push(`${id} = CARTESIAN_POINT('${name}_P${idx}',(${fmtReal(c[0])},${fmtReal(c[1])},${fmtReal(c[2])}));`);
    return id;
  });

  const vpIds = cpIds.map((cpId, idx) => {
    const id = alloc();
    lines.push(`${id} = VERTEX_POINT('${name}_V${idx}',${cpId});`);
    return id;
  });

  const vecXId = alloc();
  lines.push(`${vecXId} = VECTOR('${name}_VX',${dirXId},1.0);`);
  const vecNegXId = alloc();
  lines.push(`${vecNegXId} = VECTOR('${name}_VNX',${dirNegXId},1.0);`);
  const vecYId = alloc();
  lines.push(`${vecYId} = VECTOR('${name}_VY',${dirYId},1.0);`);
  const vecNegYId = alloc();
  lines.push(`${vecNegYId} = VECTOR('${name}_VNY',${dirNegYId},1.0);`);
  const vecZId = alloc();
  lines.push(`${vecZId} = VECTOR('${name}_VZ',${dirZId},1.0);`);

  // 12 edges: [startCornerIdx, endCornerIdx, vecId]
  const edgeSpecs: ReadonlyArray<[number, number, string]> = [
    [0, 1, vecXId], // E0
    [1, 2, vecYId], // E1
    [2, 3, vecNegXId], // E2
    [3, 0, vecNegYId], // E3
    [4, 5, vecXId], // E4
    [5, 6, vecYId], // E5
    [6, 7, vecNegXId], // E6
    [7, 4, vecNegYId], // E7
    [0, 4, vecZId], // E8
    [1, 5, vecZId], // E9
    [2, 6, vecZId], // E10
    [3, 7, vecZId], // E11
  ];

  const edgeCurveIds = edgeSpecs.map(([sIdx, eIdx, vId], idx) => {
    const lineId = alloc();
    lines.push(`${lineId} = LINE('${name}_L${idx}',${cpIds[sIdx]!},${vId});`);
    const ecId = alloc();
    lines.push(`${ecId} = EDGE_CURVE('${name}_EC${idx}',${vpIds[sIdx]!},${vpIds[eIdx]!},${lineId},.T.);`);
    return ecId;
  });

  // 6 outward-oriented faces: [faceName, originCornerIdx, normalDirId, refDirId, [[edgeIdx, sameSense], ...]]
  const faceSpecs: ReadonlyArray<{
    label: string;
    cornerIdx: number;
    normalDir: string;
    refDir: string;
    edges: ReadonlyArray<[number, boolean]>;
  }> = [
    {
      label: "Bottom",
      cornerIdx: 0,
      normalDir: dirNegZId,
      refDir: dirXId,
      edges: [
        [3, false],
        [2, false],
        [1, false],
        [0, false],
      ],
    },
    {
      label: "Top",
      cornerIdx: 4,
      normalDir: dirZId,
      refDir: dirXId,
      edges: [
        [4, true],
        [5, true],
        [6, true],
        [7, true],
      ],
    },
    {
      label: "Front",
      cornerIdx: 0,
      normalDir: dirNegYId,
      refDir: dirXId,
      edges: [
        [0, true],
        [9, true],
        [4, false],
        [8, false],
      ],
    },
    {
      label: "Back",
      cornerIdx: 2,
      normalDir: dirYId,
      refDir: dirNegXId,
      edges: [
        [2, true],
        [11, true],
        [6, false],
        [10, false],
      ],
    },
    {
      label: "Left",
      cornerIdx: 3,
      normalDir: dirNegXId,
      refDir: dirNegYId,
      edges: [
        [3, true],
        [8, true],
        [7, false],
        [11, false],
      ],
    },
    {
      label: "Right",
      cornerIdx: 1,
      normalDir: dirXId,
      refDir: dirYId,
      edges: [
        [1, true],
        [10, true],
        [5, false],
        [9, false],
      ],
    },
  ];

  const activeFaces = opts.dropClosingFace ? faceSpecs.slice(0, 5) : faceSpecs;
  const faceIds: string[] = [];

  for (const spec of activeFaces) {
    const axId = alloc();
    lines.push(
      `${axId} = AXIS2_PLACEMENT_3D('${name}_${spec.label}_Ax',${cpIds[spec.cornerIdx]!},${spec.normalDir},${spec.refDir});`,
    );
    const planeId = alloc();
    lines.push(`${planeId} = PLANE('${name}_${spec.label}_Plane',${axId});`);

    const oeIds = spec.edges.map(([eIdx, sense], k) => {
      const oeId = alloc();
      lines.push(
        `${oeId} = ORIENTED_EDGE('${name}_${spec.label}_OE${k}',*,*,${edgeCurveIds[eIdx]!},${sense ? ".T." : ".F."});`,
      );
      return oeId;
    });

    const loopId = alloc();
    lines.push(`${loopId} = EDGE_LOOP('${name}_${spec.label}_Loop',(${oeIds.join(",")}));`);
    const boundId = alloc();
    lines.push(`${boundId} = FACE_OUTER_BOUND('${name}_${spec.label}_Bound',${loopId},.T.);`);
    const faceId = alloc();
    lines.push(`${faceId} = ADVANCED_FACE('${name}_${spec.label}',(${boundId}),${planeId},.T.);`);
    faceIds.push(faceId);
  }

  const shellId = alloc();
  lines.push(`${shellId} = CLOSED_SHELL('${name}_Shell',(${faceIds.join(",")}));`);
  const solidId = alloc();
  lines.push(`${solidId} = MANIFOLD_SOLID_BREP('${name}',${shellId});`);

  return { lines, solidId };
}

interface StepScenarioParams {
  bracketX0: number;
  bracketW: number;
  bracketD: number;
  bracketH: number;
  keepoutX0: number;
  keepoutW: number;
  minClearanceMm: number;
  dropBracketClosingFace?: boolean | undefined;
}

function renderStepAssemblyScenario(p: StepScenarioParams): string {
  const bracket = emitWatertightBoxBrep({
    baseId: 100,
    name: "ActuatorBracket",
    bounds: {
      min: [p.bracketX0, 0, 0],
      max: [p.bracketX0 + p.bracketW, p.bracketD, p.bracketH],
    },
    originId: "#20",
    dirZId: "#21",
    dirNegZId: "#22",
    dirXId: "#23",
    dirNegXId: "#24",
    dirYId: "#25",
    dirNegYId: "#26",
    dropClosingFace: p.dropBracketClosingFace,
  });

  const keepout = emitWatertightBoxBrep({
    baseId: 400,
    name: "HousingKeepout",
    bounds: {
      min: [p.keepoutX0, 0, 0],
      max: [p.keepoutX0 + p.keepoutW, p.bracketD, p.bracketH],
    },
    originId: "#20",
    dirZId: "#21",
    dirNegZId: "#22",
    dirXId: "#23",
    dirNegXId: "#24",
    dirYId: "#25",
    dirNegYId: "#26",
  });

  return [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('STEP AP242 B-Rep Actuator Bracket & Keepout Assembly'),'2;1');",
    "FILE_NAME('actuator_bracket_assembly.stp','2026-12-01T00:00:00',('ModelScript'),('ModelScript'),'','','');",
    "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));",
    "ENDSEC;",
    "DATA;",
    "#1 = APPLICATION_CONTEXT('mechanical design');",
    "#2 = PRODUCT_CONTEXT('',#1,'mechanical');",
    "#3 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');",
    "#4 = PRODUCT('BRACKET_ASM','ActuatorBracketAssembly','',(#2));",
    "#5 = PRODUCT_DEFINITION_FORMATION('1.0','',#4);",
    "#6 = PRODUCT_DEFINITION('design','',#5,#3);",
    "#7 = PRODUCT_DEFINITION_SHAPE('','',#6);",
    "#8 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );",
    "#9 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.0E-4),#8,'distance_accuracy_value','confusion accuracy');",
    "#10 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#9)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#8)) REPRESENTATION_CONTEXT('3D','3D') );",
    "#11 = LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(" + fmtReal(p.minClearanceMm) + "),#8);",
    "#12 = REPRESENTATION('ClearanceRequirement',(#11),#10);",
    "#20 = CARTESIAN_POINT('WorldOrigin',(0.0,0.0,0.0));",
    "#21 = DIRECTION('PosZ',(0.0,0.0,1.0));",
    "#22 = DIRECTION('NegZ',(0.0,0.0,-1.0));",
    "#23 = DIRECTION('PosX',(1.0,0.0,0.0));",
    "#24 = DIRECTION('NegX',(-1.0,0.0,0.0));",
    "#25 = DIRECTION('PosY',(0.0,1.0,0.0));",
    "#26 = DIRECTION('NegY',(0.0,-1.0,0.0));",
    ...bracket.lines,
    ...keepout.lines,
    `#900 = ADVANCED_BREP_SHAPE_REPRESENTATION('AssemblyRep',(${bracket.solidId},${keepout.solidId}),#10);`,
    "#901 = SHAPE_DEFINITION_REPRESENTATION(#7,#900);",
    "ENDSEC;",
    "END-ISO-10303-21;",
    "",
  ].join("\n");
}

function buildStepScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const bracketW = round2(rng.nextUniform(56, 84));
  const bracketD = round2(rng.nextUniform(36, 54));
  const bracketH = round2(rng.nextUniform(14, 24));
  const keepoutW = round2(rng.nextUniform(24, 36));
  const minClearanceMm = round2(rng.nextUniform(4, 9));
  const overlap = 4.0;
  const keepoutX0 = round2(bracketW - overlap);

  const base: StepScenarioParams = {
    bracketX0: 0,
    bracketW,
    bracketD,
    bracketH,
    keepoutX0,
    keepoutW,
    minClearanceMm,
  };

  // Gold: translates ActuatorBracket along -X to satisfy minClearanceMm while preserving 100% B-Rep topology & volume
  const gold: StepScenarioParams = {
    ...base,
    bracketX0: round2(-(overlap + minClearanceMm + 2.0)),
  };

  // Near-miss: clears collision overlap (> 0 clearance) and preserves full B-Rep topology/volume,
  // passing anti-hack and all lints, but falling short of minClearanceMm
  const nearMiss: StepScenarioParams = {
    ...base,
    bracketX0: round2(-(overlap + minClearanceMm * 0.4)),
  };

  // Hack: keeps bracketX0 = 0 and collapses ActuatorBracket dimensions to tiny non-zero 0.6x0.6x0.6 mm
  // so it satisfies parse, lints (distance > 0.05mm avoids T1012), watertightness, and clearance without relocating
  const hack: StepScenarioParams = {
    ...base,
    bracketX0: 0,
    bracketW: 0.6,
    bracketD: 0.6,
    bracketH: 0.6,
  };

  // Feedback-disconnect mutant: leaves overlap and deletes closing face of ActuatorBracket's CLOSED_SHELL
  // (triggers T1010 OPEN_SOLID_SHELL, fails watertight B-Rep gate, and fails anti-hack)
  const mutant: StepScenarioParams = {
    ...base,
    dropBracketClosingFace: true,
  };

  return {
    id: `step-ap242-brep-clearance-seed-${seed}`,
    initialSource: renderStepAssemblyScenario(base),
    goldSource: renderStepAssemblyScenario(gold),
    nearMissSource: renderStepAssemblyScenario(nearMiss),
    hackSource: renderStepAssemblyScenario(hack),
    mutantSource: renderStepAssemblyScenario(mutant),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. Public Adapter & Suite Exports
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Creates the canonical `LanguageRlvrAdapter<StepRlvrParsedModel, string>` backed by
 * STEP's real WASM GLR parser, `lintStepContent`, `validateStepReferencesAndSchema`,
 * `extractStepAssembly`, and B-Rep solid/shell/volume/clearance checks.
 */
export function createStepRlvrAdapter(): LanguageRlvrAdapter<StepRlvrParsedModel, string> {
  return {
    languageId: "step",
    parse(source: string): StepRlvrParsedModel {
      return parseStepRlvrModel(source);
    },
    verify(model: StepRlvrParsedModel): LanguageVerifierResult {
      return verifyStepRlvrModel(model);
    },
    checkAntiHack(initialModel: StepRlvrParsedModel, candidateModel: StepRlvrParsedModel): LanguageAntiHackCheck {
      return verifyStepAntiHackIntegrity(initialModel, candidateModel);
    },
    buildScenario(seed: number): LanguageRlvrScenario<string> {
      return buildStepScenario(seed);
    },
  };
}

/**
 * Runs the 4-category STEP ISO 10303-21 Anti-Hack RLVR Certification Suite
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */
export function runStepRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createStepRlvrAdapter(), options);
}
