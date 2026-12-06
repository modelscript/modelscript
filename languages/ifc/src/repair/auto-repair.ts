// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Closed-Loop Autonomous IFC Repair Engine.
 *
 * Iteratively evaluates an IFC4 STEP document across 3D geometry compilation,
 * BVH/triangle clash detection, and SMT-LIB/Z3 building-code verification, then
 * synthesizes lossless SPF writeback patches (`resizeIfcElement`,
 * `updateIfcPropertyValue`, `applyIfcPlacementTransform`, and void-opening
 * creation) until clashes are eliminated and all requested code packs pass.
 */

import type { AABB } from "@modelscript/cad";
import { extractParamList, extractParamNumber, extractParamRef } from "../ifc-utils.js";
import { indexIfcDocument } from "../indexing.js";
import { detectIfcClashes, type IfcClashDetectionOptions } from "../lints/clash-clearance.js";
import { compileIfcDocument } from "../tessellator.js";
import type {
  IfcClashReportItem,
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcSerializedMesh,
  IfcVerificationWitness,
} from "../types.js";
import {
  extractCodeFactsFromIndex,
  resolveCodeThresholds,
  verifyIfcBuildingCodes,
  type CodeRulePack,
  type CodeThresholds,
  type IfcCodeVerificationFacts,
  type ResolvedCodeThresholds,
} from "../verification/index.js";
import { applyIfcPlacementTransform, generateIfcGuid, resizeIfcElement, updateIfcPropertyValue } from "../writeback.js";

const ALL_RULE_PACKS: readonly CodeRulePack[] = ["egress", "fire", "envelope", "clearance"];

const MEP_TYPE_PREFIXES = [
  "IFCDUCT",
  "IFCPIPE",
  "IFCCABLE",
  "IFCFLOW",
  "IFCAIRTERMINAL",
  "IFCDISTRIBUTION",
  "IFCPUMP",
  "IFCVALVE",
  "IFCDAMPER",
  "IFCFAN",
  "IFCFILTER",
  "IFCSANITARY",
  "IFCLIGHTFIXTURE",
];

const STRUCTURAL_TYPE_PREFIXES = [
  "IFCBEAM",
  "IFCCOLUMN",
  "IFCSLAB",
  "IFCWALL",
  "IFCFOOTING",
  "IFCPILE",
  "IFCMEMBER",
  "IFCPLATE",
  "IFCROOF",
  "IFCSTAIR",
  "IFCRAMP",
];

/** Options configuring {@link repairIfcModel}. */
export interface RepairIfcOptions {
  /** Maximum closed-loop repair iterations (default: `4`). */
  maxIterations?: number | undefined;
  /** Building-code rule packs to verify and repair (default: all 4 packs). */
  rules?: CodeRulePack[] | undefined;
  /** Building-code thresholds (defaults to `DEFAULT_CODE_THRESHOLDS`). */
  thresholds?: CodeThresholds | undefined;
  /** Clash detection options forwarded to `detectIfcClashes`. */
  clashOptions?: Omit<IfcClashDetectionOptions, "index"> | undefined;
  /** Whether to invoke Z3 when available (defaults to `verifyIfcBuildingCodes` default). */
  useZ3?: boolean | undefined;
  /** Extra clearance margin in meters added when separating clashing elements (default: `0.05`). */
  clearanceMarginM?: number | undefined;
  /** Minimum door width target in meters when widening non-ADA doors (default: `0.90`). */
  targetDoorWidthM?: number | undefined;
  /** Target window U-value in W/m²K when upgrading glazing (default: `1.3`). */
  targetWindowU?: number | undefined;
  /** Target external wall U-value in W/m²K when upgrading insulation (default: `0.25`). */
  targetWallU?: number | undefined;
}

/** Record describing a single lossless SPF repair patch applied during the loop. */
export interface IfcAppliedPatch {
  iteration: number;
  category: "egress" | "fire" | "envelope" | "clash" | "clearance";
  entityId: number;
  entityType: string;
  action: "resize" | "update-property" | "placement-transform" | "create-opening";
  description: string;
  details: Record<string, number | string | boolean>;
}

/** Snapshot of clash and building-code verification diagnostics at a pipeline checkpoint. */
export interface IfcRepairDiagnosticsSnapshot {
  clashCount: number;
  clashes: IfcClashReportItem[];
  witnesses: IfcVerificationWitness[];
  passedAllRules: boolean;
  failedRuleCategories: CodeRulePack[];
}

/** Result returned by {@link repairIfcModel}. */
export interface IfcAutoRepairResult {
  repairedText: string;
  patchesApplied: IfcAppliedPatch[];
  before: IfcRepairDiagnosticsSnapshot;
  after: IfcRepairDiagnosticsSnapshot;
  converged: boolean;
  iterations: number;
}

interface EvaluationState {
  index: IfcDocumentIndex;
  meshes: IfcSerializedMesh[];
  clashes: IfcClashReportItem[];
  witnesses: IfcVerificationWitness[];
  facts: IfcCodeVerificationFacts;
  snapshot: IfcRepairDiagnosticsSnapshot;
}

function classifyDiscipline(ifcType: string): "mep" | "structural" | "opening-filler" | "other" {
  const upper = ifcType.toUpperCase();
  if (MEP_TYPE_PREFIXES.some((p) => upper.startsWith(p))) return "mep";
  if (STRUCTURAL_TYPE_PREFIXES.some((p) => upper.startsWith(p))) return "structural";
  if (upper.startsWith("IFCDOOR") || upper.startsWith("IFCWINDOW")) return "opening-filler";
  return "other";
}

function isWallType(ifcType: string): boolean {
  const upper = ifcType.toUpperCase();
  return upper === "IFCWALL" || upper === "IFCWALLSTANDARDCASE" || upper === "IFCCURTAINWALL";
}

function isDoorOrWindowType(ifcType: string): boolean {
  const upper = ifcType.toUpperCase();
  return (
    upper === "IFCDOOR" || upper === "IFCDOORSTANDARDCASE" || upper === "IFCWINDOW" || upper === "IFCWINDOWSTANDARDCASE"
  );
}

function defaultPsetForElementType(ifcType: string): string {
  const upper = ifcType.toUpperCase();
  if (upper.startsWith("IFCDOOR")) return "Pset_DoorCommon";
  if (upper.startsWith("IFCWINDOW")) return "Pset_WindowCommon";
  if (upper.startsWith("IFCSLAB")) return "Pset_SlabCommon";
  if (upper === "IFCCURTAINWALL") return "Pset_CurtainWallCommon";
  if (upper.startsWith("IFCSPACE")) return "Pset_SpaceThermalRequirements";
  return "Pset_WallCommon";
}

function findPropertyPsetName(
  index: IfcDocumentIndex,
  entityId: number,
  propCandidates: string[],
  fallbackPset: string,
): string {
  const psets = index.propertySetsByElementId.get(entityId) ?? [];
  const lowerTargets = new Set(propCandidates.map((p) => p.toLowerCase()));
  for (const pset of psets) {
    for (const [key, prop] of Object.entries(pset.properties)) {
      if (lowerTargets.has(key.toLowerCase()) || lowerTargets.has(prop.name.toLowerCase())) {
        return pset.name;
      }
    }
  }
  return fallbackPset;
}

function findFillingsOpeningIds(index: IfcDocumentIndex, fillerId: number): number[] {
  const out: number[] = [];
  for (const [openingId, fillIds] of index.fillsByOpeningId) {
    if (fillIds.includes(fillerId)) {
      out.push(openingId);
    }
  }
  return out;
}

function extractFirstRectDimensions(
  index: IfcDocumentIndex,
  ent: IfcEntityRecord,
): { xDim?: number | undefined; yDim?: number | undefined; depth?: number | undefined } {
  const shapeId = extractParamRef(ent.args[6]);
  const shapeEnt = shapeId !== undefined ? index.entitiesById.get(shapeId) : undefined;
  if (!shapeEnt) return {};

  for (const repRef of extractParamList(shapeEnt.args[2])) {
    const repId = extractParamRef(repRef);
    const repEnt = repId !== undefined ? index.entitiesById.get(repId) : undefined;
    if (!repEnt) continue;
    for (const itemRef of extractParamList(repEnt.args[3])) {
      const itemId = extractParamRef(itemRef);
      const itemEnt = itemId !== undefined ? index.entitiesById.get(itemId) : undefined;
      if (!itemEnt) continue;
      if (itemEnt.type === "IFCEXTRUDEDAREASOLID" || itemEnt.type === "IFCEXTRUDEDAREASOLIDTAPERED") {
        const depth = extractParamNumber(itemEnt.args[3]);
        const profId = extractParamRef(itemEnt.args[0]);
        const profEnt = profId !== undefined ? index.entitiesById.get(profId) : undefined;
        if (profEnt && (profEnt.type === "IFCRECTANGLEPROFILEDEF" || profEnt.type === "IFCRECTANGLEHOLLOWPROFILEDEF")) {
          return {
            xDim: extractParamNumber(profEnt.args[3]),
            yDim: extractParamNumber(profEnt.args[4]),
            depth,
          };
        }
        return { depth };
      }
    }
  }
  return {};
}

function formatSpfReal(value: number): string {
  const clean = Math.abs(value) < 1e-12 ? 0 : Number(value.toFixed(6));
  const str = String(clean);
  if (str.includes("e") || str.includes("E")) {
    return clean.toFixed(6);
  }
  return str.includes(".") ? str : `${str}.0`;
}

function findDataEndsecInsertionOffset(text: string): { offset: number; needsLeadingEol: boolean } {
  const len = text.length;
  let i = 0;
  let inString = false;
  let seenData = false;

  const isIdentChar = (c: number): boolean =>
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (!inString && ch === 47 && i + 1 < len && text.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < len) {
        if (text.charCodeAt(i) === 42 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === 39) {
      if (inString && i + 1 < len && text.charCodeAt(i + 1) === 39) {
        i += 2;
        continue;
      }
      inString = !inString;
      i++;
      continue;
    }
    if (!inString && isIdentChar(ch)) {
      const start = i;
      while (i < len && isIdentChar(text.charCodeAt(i))) i++;
      const kw = text.slice(start, i).toUpperCase();
      let j = i;
      while (j < len && text.charCodeAt(j) <= 32) j++;
      if (j < len && text.charCodeAt(j) === 59) {
        if (kw === "DATA") {
          seenData = true;
        } else if (seenData && kw === "ENDSEC") {
          let lineStart = start;
          while (lineStart > 0 && (text.charCodeAt(lineStart - 1) === 32 || text.charCodeAt(lineStart - 1) === 9)) {
            lineStart--;
          }
          const atLineStart = lineStart === 0 || text.charCodeAt(lineStart - 1) === 10;
          return {
            offset: atLineStart ? lineStart : start,
            needsLeadingEol: !atLineStart,
          };
        }
      }
      continue;
    }
    i++;
  }
  return { offset: len, needsLeadingEol: len > 0 && text.charCodeAt(len - 1) !== 10 };
}

/**
 * Creates an `IFCOPENINGELEMENT` + `IFCRELVOIDSELEMENT` + `IFCRELFILLSELEMENT`
 * so a door/window embedded directly inside a wall becomes a proper voided host-filler pair.
 */
function createVoidOpeningForWallFiller(
  text: string,
  wallId: number,
  fillerId: number,
): { text: string; openingId: number } | null {
  const index = indexIfcDocument(text);
  const wallEnt = index.entitiesById.get(wallId);
  const fillerEnt = index.entitiesById.get(fillerId);
  if (!wallEnt || !fillerEnt) return null;

  // Already linked through void/fill?
  const existingOpenings = index.voidsByElementId.get(wallId) ?? [];
  for (const opId of existingOpenings) {
    if ((index.fillsByOpeningId.get(opId) ?? []).includes(fillerId)) {
      return null;
    }
  }

  let maxId = 0;
  for (const ent of index.entities) {
    if (ent.id > maxId) maxId = ent.id;
  }
  const allocId = (): number => {
    maxId += 1;
    while (index.entitiesById.has(maxId)) maxId += 1;
    return maxId;
  };

  const scale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
  const fillerDims = extractFirstRectDimensions(index, fillerEnt);
  const wallDims = extractFirstRectDimensions(index, wallEnt);

  const fillerH = extractParamNumber(fillerEnt.args[8]) ?? fillerDims.depth ?? 2.1 / scale;
  const fillerW = extractParamNumber(fillerEnt.args[9]) ?? fillerDims.xDim ?? 1.0 / scale;

  const wallThickness =
    wallDims.xDim !== undefined && wallDims.yDim !== undefined ? Math.min(wallDims.xDim, wallDims.yDim) : 0.2 / scale;
  const openingThickness = Math.max(wallThickness + 0.15 / scale, 0.3 / scale);

  const ownerHist = index.entitiesByType.get("IFCOWNERHISTORY")?.[0];
  const ownerRef = ownerHist ? `#${ownerHist.id}` : "$";
  const geomCtx = index.entitiesByType.get("IFCGEOMETRICREPRESENTATIONCONTEXT")?.[0];
  const ctxRef = geomCtx ? `#${geomCtx.id}` : "$";
  const fillerPlId = extractParamRef(fillerEnt.args[5]);
  const fillerPlRef = fillerPlId !== undefined ? `#${fillerPlId}` : "$";

  const pt3dId = allocId();
  const pt2dId = allocId();
  const dirZId = allocId();
  const axis2dId = allocId();
  const axis3dId = allocId();
  const openPlId = allocId();
  const profId = allocId();
  const extId = allocId();
  const repId = allocId();
  const shapeId = allocId();
  const openId = allocId();
  const voidRelId = allocId();
  const fillRelId = allocId();

  const lines = [
    `#${pt3dId}=IFCCARTESIANPOINT((0.,0.,0.));`,
    `#${pt2dId}=IFCCARTESIANPOINT((0.,0.));`,
    `#${dirZId}=IFCDIRECTION((0.,0.,1.));`,
    `#${axis2dId}=IFCAXIS2PLACEMENT2D(#${pt2dId},$);`,
    `#${axis3dId}=IFCAXIS2PLACEMENT3D(#${pt3dId},$,$);`,
    `#${openPlId}=IFCLOCALPLACEMENT(${fillerPlRef},#${axis3dId});`,
    `#${profId}=IFCRECTANGLEPROFILEDEF(.AREA.,'AutoOpeningProfile_${fillerId}',#${axis2dId},${formatSpfReal(fillerW)},${formatSpfReal(openingThickness)});`,
    `#${extId}=IFCEXTRUDEDAREASOLID(#${profId},#${axis3dId},#${dirZId},${formatSpfReal(fillerH)});`,
    `#${repId}=IFCSHAPEREPRESENTATION(${ctxRef},'Body','SweptSolid',(#${extId}));`,
    `#${shapeId}=IFCPRODUCTDEFINITIONSHAPE($,$,(#${repId}));`,
    `#${openId}=IFCOPENINGELEMENT('${generateIfcGuid()}',${ownerRef},'AutoOpening_${fillerId}',$,$,#${openPlId},#${shapeId},'OP-${fillerId}',.OPENING.);`,
    `#${voidRelId}=IFCRELVOIDSELEMENT('${generateIfcGuid()}',${ownerRef},$,$,#${wallId},#${openId});`,
    `#${fillRelId}=IFCRELFILLSELEMENT('${generateIfcGuid()}',${ownerRef},$,$,#${openId},#${fillerId});`,
  ];

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const { offset, needsLeadingEol } = findDataEndsecInsertionOffset(text);
  const block = (needsLeadingEol ? eol : "") + lines.join(eol) + eol;
  return {
    text: text.slice(0, offset) + block + text.slice(offset),
    openingId: openId,
  };
}

function aabbVolume(box: AABB): number {
  return (
    Math.max(0, box.max[0] - box.min[0]) * Math.max(0, box.max[1] - box.min[1]) * Math.max(0, box.max[2] - box.min[2])
  );
}

function shiftAabb(box: AABB, delta: [number, number, number]): AABB {
  return {
    min: [box.min[0] + delta[0], box.min[1] + delta[1], box.min[2] + delta[2]],
    max: [box.max[0] + delta[0], box.max[1] + delta[1], box.max[2] + delta[2]],
  };
}

function aabbsClearWithMargin(a: AABB, b: AABB, margin: number): boolean {
  return (
    a.max[0] + margin <= b.min[0] ||
    b.max[0] + margin <= a.min[0] ||
    a.max[1] + margin <= b.min[1] ||
    b.max[1] + margin <= a.min[1] ||
    a.max[2] + margin <= b.min[2] ||
    b.max[2] + margin <= a.min[2]
  );
}

function buildStoreyElevationLookup(index: IfcDocumentIndex): Map<number, number> {
  const map = new Map<number, number>();
  const scale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
  for (const storey of index.entitiesByType.get("IFCBUILDINGSTOREY") ?? []) {
    const elev = extractParamNumber(storey.args[9]);
    if (elev !== undefined) {
      map.set(storey.id, elev * scale);
    }
  }
  return map;
}

function computeMinimumClearanceVector(
  movableMesh: IfcSerializedMesh,
  stationaryMesh: IfcSerializedMesh,
  allMeshes: readonly IfcSerializedMesh[],
  index: IfcDocumentIndex,
  storeyElevations: ReadonlyMap<number, number>,
  minClearHeightM: number,
  margin: number,
  softMargin: number,
): [number, number, number] {
  const A = stationaryMesh.aabb;
  const B = movableMesh.aabb;

  const storeyId = index.containedInStoreyByElementId.get(movableMesh.id);
  const storeyZ = storeyId !== undefined ? (storeyElevations.get(storeyId) ?? 0) : 0;

  const dzPlus = A.max[2] - B.min[2] + margin;
  const dzMinus = -(B.max[2] - A.min[2] + margin);
  const dyPlus = A.max[1] - B.min[1] + margin;
  const dyMinus = -(B.max[1] - A.min[1] + margin);
  const dxPlus = A.max[0] - B.min[0] + margin;
  const dxMinus = -(B.max[0] - A.min[0] + margin);

  // Build port-connected skip set for movableMesh so connected fittings aren't treated as collisions
  const ignoredIds = new Set<number>([movableMesh.id]);
  for (const conn of index.portConnections) {
    if (conn.relatingElementId === movableMesh.id && conn.relatedElementId !== undefined) {
      ignoredIds.add(conn.relatedElementId);
    }
    if (conn.relatedElementId === movableMesh.id && conn.relatingElementId !== undefined) {
      ignoredIds.add(conn.relatingElementId);
    }
  }

  interface CandidateShift {
    delta: [number, number, number];
    axisPriority: number; // 0 for Z/Y, 1 for X
    magnitude: number;
    clashFree: boolean;
    preservesHeadroom: boolean;
  }

  const rawCandidates: Array<{ delta: [number, number, number]; axisPriority: number }> = [
    { delta: [0, 0, dzPlus], axisPriority: 0 },
    { delta: [0, 0, dzMinus], axisPriority: 0 },
    { delta: [0, dyPlus, 0], axisPriority: 0 },
    { delta: [0, dyMinus, 0], axisPriority: 0 },
    { delta: [dxPlus, 0, 0], axisPriority: 1 },
    { delta: [dxMinus, 0, 0], axisPriority: 1 },
  ];

  const evaluated: CandidateShift[] = [];
  for (const cand of rawCandidates) {
    const shifted = shiftAabb(B, cand.delta);
    const preservesHeadroom = shifted.min[2] - storeyZ >= minClearHeightM - 1e-6;

    let clashFree = true;
    for (const other of allMeshes) {
      if (ignoredIds.has(other.id)) continue;
      const otherUpper = other.ifcType.toUpperCase();
      if (otherUpper === "IFCSPACE" || otherUpper === "IFCOPENINGELEMENT") continue;
      if (!aabbsClearWithMargin(shifted, other.aabb, softMargin)) {
        clashFree = false;
        break;
      }
    }

    evaluated.push({
      delta: cand.delta,
      axisPriority: cand.axisPriority,
      magnitude: Math.hypot(cand.delta[0], cand.delta[1], cand.delta[2]),
      clashFree,
      preservesHeadroom,
    });
  }

  evaluated.sort((a, b) => {
    if (a.clashFree !== b.clashFree) return a.clashFree ? -1 : 1;
    if (a.preservesHeadroom !== b.preservesHeadroom) return a.preservesHeadroom ? -1 : 1;
    if (a.axisPriority !== b.axisPriority) return a.axisPriority - b.axisPriority;
    return a.magnitude - b.magnitude;
  });

  return evaluated[0]!.delta;
}

async function evaluateModelState(
  text: string,
  rules: CodeRulePack[],
  thresholds: ResolvedCodeThresholds,
  clashOptions: Omit<IfcClashDetectionOptions, "index"> | undefined,
  useZ3: boolean | undefined,
): Promise<EvaluationState> {
  const index = indexIfcDocument(text);
  const meshes = compileIfcDocument(index, { applyVoids: true });
  const clashes = detectIfcClashes(meshes, { ...clashOptions, index });
  const witnesses = await verifyIfcBuildingCodes(index, {
    rules,
    thresholds,
    useZ3,
  });
  const facts = extractCodeFactsFromIndex(index);
  const failedRuleCategories = witnesses.filter((w) => !w.passed).map((w) => w.category);

  return {
    index,
    meshes,
    clashes,
    witnesses,
    facts,
    snapshot: {
      clashCount: clashes.length,
      clashes,
      witnesses,
      passedAllRules: failedRuleCategories.length === 0,
      failedRuleCategories,
    },
  };
}

/**
 * Runs an autonomous closed-loop BIM repair cycle across 3D compilation, clash detection,
 * formal code verification (`egress`, `fire`, `envelope`, `clearance`), and lossless SPF writeback.
 */
export async function repairIfcModel(text: string, options: RepairIfcOptions = {}): Promise<IfcAutoRepairResult> {
  const maxIterations = Math.max(1, options.maxIterations ?? 4);
  const rules: CodeRulePack[] = options.rules && options.rules.length > 0 ? [...options.rules] : [...ALL_RULE_PACKS];
  const thresholds = resolveCodeThresholds(options.thresholds);
  const clearanceMarginM = Math.max(0.01, options.clearanceMarginM ?? 0.05);
  const targetDoorWidthFloor = options.targetDoorWidthM ?? 0.9;
  const targetWindowUCap = options.targetWindowU ?? 1.3;
  const targetWallUCap = options.targetWallU ?? 0.25;

  let currentText = text;
  const patchesApplied: IfcAppliedPatch[] = [];

  let state = await evaluateModelState(currentText, rules, thresholds, options.clashOptions, options.useZ3);
  const before = state.snapshot;

  const isConverged = (snap: IfcRepairDiagnosticsSnapshot): boolean => snap.clashCount === 0 && snap.passedAllRules;

  if (isConverged(before)) {
    return {
      repairedText: currentText,
      patchesApplied,
      before,
      after: before,
      converged: true,
      iterations: 0,
    };
  }

  let iterations = 0;

  for (let iter = 1; iter <= maxIterations; iter++) {
    iterations = iter;
    let iterPatchCount = 0;
    let geometryChangedThisIter = false;

    const witnessByCategory = new Map<CodeRulePack, IfcVerificationWitness>();
    for (const w of state.witnesses) {
      witnessByCategory.set(w.category, w);
    }

    // -----------------------------------------------------------------------
    // 1. Egress: widen non-ADA narrow doors & narrow corridors
    // -----------------------------------------------------------------------
    const egressWitness = witnessByCategory.get("egress");
    const clearanceWitness = witnessByCategory.get("clearance");
    if (egressWitness && !egressWitness.passed) {
      const targetDoorW = Math.max(targetDoorWidthFloor, thresholds.minDoorWidthM);
      for (const door of state.facts.doors) {
        if (door.widthM >= thresholds.minDoorWidthM) continue;
        const needsHeight =
          clearanceWitness &&
          !clearanceWitness.passed &&
          door.heightM !== undefined &&
          door.heightM < thresholds.minClearHeightM;
        const targetDoorH = needsHeight ? thresholds.minClearHeightM : undefined;

        const res = resizeIfcElement(currentText, door.entityId, {
          width: targetDoorW,
          ...(targetDoorH !== undefined ? { height: targetDoorH } : {}),
        });
        if (res.updatedIds.length > 0) {
          currentText = res.text;
          iterPatchCount++;
          geometryChangedThisIter = true;
          patchesApplied.push({
            iteration: iter,
            category: "egress",
            entityId: door.entityId,
            entityType: "IFCDOOR",
            action: "resize",
            description: `Widened door #${door.entityId} ('${door.name}') from ${door.widthM.toFixed(3)} m to ${targetDoorW.toFixed(3)} m`,
            details: {
              previousWidthM: door.widthM,
              newWidthM: targetDoorW,
              ...(targetDoorH !== undefined ? { newHeightM: targetDoorH } : {}),
            },
          });

          // Keep any linked IFCOPENINGELEMENT synchronized
          for (const opId of findFillingsOpeningIds(state.index, door.entityId)) {
            const opRes = resizeIfcElement(currentText, opId, {
              width: targetDoorW,
              ...(targetDoorH !== undefined ? { depth: targetDoorH } : {}),
            });
            if (opRes.updatedIds.length > 0) currentText = opRes.text;
          }
        }
      }

      for (const cor of state.facts.corridors) {
        if (cor.widthM >= thresholds.minCorridorWidthM) continue;
        const targetCorW = Math.max(1.2, thresholds.minCorridorWidthM + 0.05);
        const corPset = findPropertyPsetName(state.index, cor.entityId, ["ClearWidth", "Width"], "Pset_SpaceCommon");
        const res = updateIfcPropertyValue(
          currentText,
          cor.entityId,
          corPset,
          "ClearWidth",
          targetCorW,
          "IFCLENGTHMEASURE",
        );
        currentText = res.text;
        iterPatchCount++;
        patchesApplied.push({
          iteration: iter,
          category: "egress",
          entityId: cor.entityId,
          entityType: "IFCSPACE",
          action: "update-property",
          description: `Updated corridor #${cor.entityId} ('${cor.name}') ClearWidth to ${targetCorW.toFixed(2)} m`,
          details: { previousWidthM: cor.widthM, newWidthM: targetCorW },
        });
      }
    }

    // Refresh index after egress edits so subsequent property edits see current offsets
    if (iterPatchCount > 0) {
      state = {
        ...state,
        index: indexIfcDocument(currentText),
      };
      state.facts = extractCodeFactsFromIndex(state.index);
    }

    // -----------------------------------------------------------------------
    // 2. Fire Compartmentation: patch missing/insufficient FireRating
    // -----------------------------------------------------------------------
    const fireWitness = witnessByCategory.get("fire");
    if (fireWitness && !fireWitness.passed) {
      const patchedFireIds = new Set<number>();
      const wallRatingHours = Math.max(2, Math.ceil(thresholds.minFireRatingHours));
      const doorRatingHours = Math.max(1, Math.ceil(thresholds.minFireRatingHours));
      const wallRatingStr = `${wallRatingHours}HR`;
      const doorRatingStr = `${doorRatingHours}HR`;

      for (const fb of state.facts.fireBoundaries) {
        if (fb.fireRatingHours < thresholds.minFireRatingHours && !patchedFireIds.has(fb.elementId)) {
          patchedFireIds.add(fb.elementId);
          const psetName = findPropertyPsetName(
            state.index,
            fb.elementId,
            ["FireRating"],
            defaultPsetForElementType(fb.elementType),
          );
          const res = updateIfcPropertyValue(
            currentText,
            fb.elementId,
            psetName,
            "FireRating",
            wallRatingStr,
            "IFCLABEL",
          );
          currentText = res.text;
          iterPatchCount++;
          patchesApplied.push({
            iteration: iter,
            category: "fire",
            entityId: fb.elementId,
            entityType: fb.elementType,
            action: "update-property",
            description: `Patched ${psetName}.FireRating='${wallRatingStr}' on compartment boundary #${fb.elementId} ('${fb.elementName}')`,
            details: { psetName, property: "FireRating", value: wallRatingStr },
          });
        }

        for (const doorId of fb.doorIds) {
          if (patchedFireIds.has(doorId)) continue;
          const door = state.facts.doors.find((d) => d.entityId === doorId);
          if (door && (door.fireRatingHours ?? 0) < thresholds.minFireRatingHours) {
            patchedFireIds.add(doorId);
            const psetName = findPropertyPsetName(state.index, doorId, ["FireRating"], "Pset_DoorCommon");
            const res = updateIfcPropertyValue(currentText, doorId, psetName, "FireRating", doorRatingStr, "IFCLABEL");
            currentText = res.text;
            iterPatchCount++;
            patchesApplied.push({
              iteration: iter,
              category: "fire",
              entityId: doorId,
              entityType: "IFCDOOR",
              action: "update-property",
              description: `Patched ${psetName}.FireRating='${doorRatingStr}' on compartment door #${doorId} ('${door.name}')`,
              details: { psetName, property: "FireRating", value: doorRatingStr },
            });
          }
        }
      }
    }

    // Refresh index before envelope checks
    if (iterPatchCount > 0) {
      state.index = indexIfcDocument(currentText);
      state.facts = extractCodeFactsFromIndex(state.index);
    }

    // -----------------------------------------------------------------------
    // 3. Envelope: upgrade window/wall U-values and scale down oversized WWR
    // -----------------------------------------------------------------------
    const envelopeWitness = witnessByCategory.get("envelope");
    if (envelopeWitness && !envelopeWitness.passed) {
      const targetWinU = Math.min(targetWindowUCap, thresholds.maxWindowU);
      const targetWallU = Math.min(targetWallUCap, thresholds.maxWallU);

      for (const win of state.facts.externalWindows) {
        if (win.uValue !== undefined && win.uValue > thresholds.maxWindowU) {
          const psetName = findPropertyPsetName(
            state.index,
            win.entityId,
            ["ThermalTransmittance", "UValue"],
            "Pset_WindowCommon",
          );
          const res = updateIfcPropertyValue(
            currentText,
            win.entityId,
            psetName,
            "ThermalTransmittance",
            targetWinU,
            "IFCTHERMALTRANSMITTANCEMEASURE",
          );
          currentText = res.text;
          iterPatchCount++;
          patchesApplied.push({
            iteration: iter,
            category: "envelope",
            entityId: win.entityId,
            entityType: "IFCWINDOW",
            action: "update-property",
            description: `Upgraded window #${win.entityId} ('${win.name}') ThermalTransmittance from ${win.uValue.toFixed(2)} to ${targetWinU.toFixed(2)} W/m²K`,
            details: { previousU: win.uValue, newU: targetWinU },
          });
        }
      }

      for (const wall of state.facts.externalWalls) {
        if (wall.uValue !== undefined && wall.uValue > thresholds.maxWallU) {
          const psetName = findPropertyPsetName(
            state.index,
            wall.entityId,
            ["ThermalTransmittance", "UValue"],
            "Pset_WallCommon",
          );
          const res = updateIfcPropertyValue(
            currentText,
            wall.entityId,
            psetName,
            "ThermalTransmittance",
            targetWallU,
            "IFCTHERMALTRANSMITTANCEMEASURE",
          );
          currentText = res.text;
          iterPatchCount++;
          patchesApplied.push({
            iteration: iter,
            category: "envelope",
            entityId: wall.entityId,
            entityType: "IFCWALL",
            action: "update-property",
            description: `Upgraded wall #${wall.entityId} ('${wall.name}') ThermalTransmittance from ${wall.uValue.toFixed(2)} to ${targetWallU.toFixed(2)} W/m²K`,
            details: { previousU: wall.uValue, newU: targetWallU },
          });
        }
      }

      // WWR reduction if window-to-wall ratio exceeds threshold
      if (state.facts.totalExternalWallAreaM2 > 0 && state.facts.externalWindows.length > 0) {
        const wwr = state.facts.totalExternalWindowAreaM2 / state.facts.totalExternalWallAreaM2;
        if (wwr > thresholds.maxWwr) {
          const targetWwr = thresholds.maxWwr * 0.9;
          const linearScale = Math.sqrt(
            (targetWwr * state.facts.totalExternalWallAreaM2) / state.facts.totalExternalWindowAreaM2,
          );
          const lenScale = state.index.units.lengthToMeter > 0 ? state.index.units.lengthToMeter : 1;

          for (const win of state.facts.externalWindows) {
            const winEnt = state.index.entitiesById.get(win.entityId);
            if (!winEnt) continue;
            const dims = extractFirstRectDimensions(state.index, winEnt);
            const curH = (extractParamNumber(winEnt.args[8]) ?? dims.depth ?? 1.5 / lenScale) * lenScale;
            const curW = (extractParamNumber(winEnt.args[9]) ?? dims.xDim ?? 2.0 / lenScale) * lenScale;
            const newW = Math.max(0.4, Number((curW * linearScale).toFixed(4)));
            const newH = Math.max(0.4, Number((curH * linearScale).toFixed(4)));

            const res = resizeIfcElement(currentText, win.entityId, { width: newW, height: newH });
            if (res.updatedIds.length > 0) {
              currentText = res.text;
              iterPatchCount++;
              geometryChangedThisIter = true;
              patchesApplied.push({
                iteration: iter,
                category: "envelope",
                entityId: win.entityId,
                entityType: "IFCWINDOW",
                action: "resize",
                description: `Resized oversized window #${win.entityId} ('${win.name}') from ${curW.toFixed(2)}x${curH.toFixed(2)} m to ${newW.toFixed(2)}x${newH.toFixed(2)} m to meet WWR <= ${thresholds.maxWwr.toFixed(2)}`,
                details: {
                  previousWwr: Number(wwr.toFixed(4)),
                  newWidthM: newW,
                  newHeightM: newH,
                },
              });

              for (const opId of findFillingsOpeningIds(state.index, win.entityId)) {
                const opRes = resizeIfcElement(currentText, opId, { width: newW, depth: newH });
                if (opRes.updatedIds.length > 0) currentText = opRes.text;
              }
            }
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // 4. Headroom Clearance: raise low beams, ducts, doors, or space clear heights
    // -----------------------------------------------------------------------
    if (iterPatchCount > 0) {
      state.index = indexIfcDocument(currentText);
      state.facts = extractCodeFactsFromIndex(state.index);
    }

    if (clearanceWitness && !clearanceWitness.passed) {
      const targetOverheadClearanceM = thresholds.minClearHeightM + clearanceMarginM;
      const handledClearanceIds = new Set<number>();

      for (const cl of state.facts.clearances) {
        if (cl.clearHeightM >= thresholds.minClearHeightM) continue;
        if (handledClearanceIds.has(cl.entityId)) continue;
        handledClearanceIds.add(cl.entityId);

        if (cl.source === "property") {
          const psetName = findPropertyPsetName(
            state.index,
            cl.entityId,
            ["ClearHeight", "FinishCeilingHeight"],
            defaultPsetForElementType(cl.ifcType),
          );
          const ent = state.index.entitiesById.get(cl.entityId);
          const dims = ent ? extractFirstRectDimensions(state.index, ent) : {};
          const lenScale = state.index.units.lengthToMeter > 0 ? state.index.units.lengthToMeter : 1;
          const extrusionDepthM = dims.depth !== undefined ? dims.depth * lenScale : undefined;
          const desiredClearM = Math.max(2.4, targetOverheadClearanceM);
          const targetSpaceClearM =
            extrusionDepthM !== undefined && extrusionDepthM >= thresholds.minClearHeightM
              ? Math.min(extrusionDepthM, desiredClearM)
              : desiredClearM;

          const res = updateIfcPropertyValue(
            currentText,
            cl.entityId,
            psetName,
            "ClearHeight",
            targetSpaceClearM,
            "IFCLENGTHMEASURE",
          );
          currentText = res.text;
          iterPatchCount++;
          patchesApplied.push({
            iteration: iter,
            category: "clearance",
            entityId: cl.entityId,
            entityType: cl.ifcType,
            action: "update-property",
            description: `Updated ${psetName}.ClearHeight on #${cl.entityId} ('${cl.name}') from ${cl.clearHeightM.toFixed(2)} m to ${targetSpaceClearM.toFixed(2)} m`,
            details: { previousHeightM: cl.clearHeightM, newHeightM: targetSpaceClearM },
          });
        } else if (cl.source === "quantity") {
          const targetSpaceClearM = Math.max(2.4, targetOverheadClearanceM);
          const res = updateIfcPropertyValue(
            currentText,
            cl.entityId,
            defaultPsetForElementType(cl.ifcType),
            "ClearHeight",
            targetSpaceClearM,
            "IFCLENGTHMEASURE",
          );
          currentText = res.text;
          iterPatchCount++;
          patchesApplied.push({
            iteration: iter,
            category: "clearance",
            entityId: cl.entityId,
            entityType: cl.ifcType,
            action: "update-property",
            description: `Added ClearHeight=${targetSpaceClearM.toFixed(2)} m on #${cl.entityId} ('${cl.name}')`,
            details: { previousHeightM: cl.clearHeightM, newHeightM: targetSpaceClearM },
          });
        } else if (cl.source === "geometry-extrusion") {
          const targetDepthM = Math.max(2.4, targetOverheadClearanceM);
          const res = resizeIfcElement(currentText, cl.entityId, { depth: targetDepthM });
          if (res.updatedIds.length > 0) {
            currentText = res.text;
            iterPatchCount++;
            geometryChangedThisIter = true;
            patchesApplied.push({
              iteration: iter,
              category: "clearance",
              entityId: cl.entityId,
              entityType: cl.ifcType,
              action: "resize",
              description: `Raised extrusion height of #${cl.entityId} ('${cl.name}') from ${cl.clearHeightM.toFixed(2)} m to ${targetDepthM.toFixed(2)} m`,
              details: { previousHeightM: cl.clearHeightM, newHeightM: targetDepthM },
            });
          }
        } else if (cl.source === "door-height") {
          const targetDoorH = thresholds.minClearHeightM;
          const res = resizeIfcElement(currentText, cl.entityId, { height: targetDoorH });
          if (res.updatedIds.length > 0) {
            currentText = res.text;
            iterPatchCount++;
            geometryChangedThisIter = true;
            patchesApplied.push({
              iteration: iter,
              category: "clearance",
              entityId: cl.entityId,
              entityType: cl.ifcType,
              action: "resize",
              description: `Raised door #${cl.entityId} ('${cl.name}') height from ${cl.clearHeightM.toFixed(2)} m to ${targetDoorH.toFixed(2)} m`,
              details: { previousHeightM: cl.clearHeightM, newHeightM: targetDoorH },
            });

            for (const opId of findFillingsOpeningIds(state.index, cl.entityId)) {
              const opRes = resizeIfcElement(currentText, opId, { depth: targetDoorH });
              if (opRes.updatedIds.length > 0) currentText = opRes.text;
            }
          }
        } else if (cl.source === "placement-elevation") {
          const dzM = Number((targetOverheadClearanceM - cl.clearHeightM).toFixed(6));
          if (dzM > 0) {
            const res = applyIfcPlacementTransform(currentText, cl.entityId, [0, 0, dzM]);
            currentText = res.text;
            iterPatchCount++;
            geometryChangedThisIter = true;
            patchesApplied.push({
              iteration: iter,
              category: "clearance",
              entityId: cl.entityId,
              entityType: cl.ifcType,
              action: "placement-transform",
              description: `Raised ${cl.ifcType} #${cl.entityId} ('${cl.name}') by +${dzM.toFixed(3)} m in Z for >= ${thresholds.minClearHeightM.toFixed(2)} m headroom`,
              details: { previousHeightM: cl.clearHeightM, deltaZM: dzM },
            });
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // 5. Geometric Clashes: re-compile if geometry changed, then resolve
    // -----------------------------------------------------------------------
    if (geometryChangedThisIter) {
      state.index = indexIfcDocument(currentText);
      state.meshes = compileIfcDocument(state.index, { applyVoids: true });
      state.clashes = detectIfcClashes(state.meshes, { ...options.clashOptions, index: state.index });
    }

    if (state.clashes.length > 0) {
      const movedThisStep = new Set<number>();
      const createdOpenings = new Set<string>();
      const storeyElevations = buildStoreyElevationLookup(state.index);
      const meshById = new Map<number, IfcSerializedMesh>();
      for (const m of state.meshes) meshById.set(m.id, m);

      for (const clash of state.clashes) {
        const aId = clash.elementA.id;
        const bId = clash.elementB.id;
        const aType = clash.elementA.ifcType;
        const bType = clash.elementB.ifcType;

        // Subcase 5a: Wall vs Door/Window without void opening -> create IFCOPENINGELEMENT
        const aIsWall = isWallType(aType);
        const bIsWall = isWallType(bType);
        const aIsFiller = isDoorOrWindowType(aType);
        const bIsFiller = isDoorOrWindowType(bType);

        if ((aIsWall && bIsFiller) || (bIsWall && aIsFiller)) {
          const wallId = aIsWall ? aId : bId;
          const fillerId = aIsWall ? bId : aId;
          const fillerType = aIsWall ? bType : aType;
          const pairId = `${wallId}:${fillerId}`;
          if (!createdOpenings.has(pairId)) {
            const voidRes = createVoidOpeningForWallFiller(currentText, wallId, fillerId);
            if (voidRes) {
              currentText = voidRes.text;
              createdOpenings.add(pairId);
              iterPatchCount++;
              patchesApplied.push({
                iteration: iter,
                category: "clash",
                entityId: fillerId,
                entityType: fillerType,
                action: "create-opening",
                description: `Created void opening #${voidRes.openingId} in wall #${wallId} for ${fillerType} #${fillerId}`,
                details: { wallId, fillerId, openingId: voidRes.openingId },
              });
            }
          }
          continue;
        }

        // Subcase 5b: MEP-vs-structural (or general physical clash) -> shift movable element
        const discA = classifyDiscipline(aType);
        const discB = classifyDiscipline(bType);
        let movableId: number;
        let stationaryId: number;
        let movableType: string;

        if (discA === "mep" && discB !== "mep") {
          movableId = aId;
          movableType = aType;
          stationaryId = bId;
        } else if (discB === "mep" && discA !== "mep") {
          movableId = bId;
          movableType = bType;
          stationaryId = aId;
        } else {
          const meshA = meshById.get(aId);
          const meshB = meshById.get(bId);
          const volA = meshA ? aabbVolume(meshA.aabb) : Infinity;
          const volB = meshB ? aabbVolume(meshB.aabb) : Infinity;
          if (volA <= volB) {
            movableId = aId;
            movableType = aType;
            stationaryId = bId;
          } else {
            movableId = bId;
            movableType = bType;
            stationaryId = aId;
          }
        }

        if (movedThisStep.has(movableId)) continue;
        const movableMesh = meshById.get(movableId);
        const stationaryMesh = meshById.get(stationaryId);
        if (!movableMesh || !stationaryMesh) continue;

        const reqMargin = Math.max(clearanceMarginM, options.clashOptions?.minClearanceM ?? 0) + 0.01;
        const softMargin = Math.max(0.01, options.clashOptions?.minClearanceM ?? 0);
        const delta = computeMinimumClearanceVector(
          movableMesh,
          stationaryMesh,
          state.meshes,
          state.index,
          storeyElevations,
          thresholds.minClearHeightM,
          reqMargin,
          softMargin,
        );

        const res = applyIfcPlacementTransform(currentText, movableId, delta);
        currentText = res.text;
        movedThisStep.add(movableId);
        iterPatchCount++;
        patchesApplied.push({
          iteration: iter,
          category: "clash",
          entityId: movableId,
          entityType: movableType,
          action: "placement-transform",
          description: `Shifted ${movableType} #${movableId} by [${delta.map((v) => v.toFixed(3)).join(", ")}] m to resolve clash with #${stationaryId}`,
          details: {
            clashingWithId: stationaryId,
            dxM: Number(delta[0].toFixed(4)),
            dyM: Number(delta[1].toFixed(4)),
            dzM: Number(delta[2].toFixed(4)),
          },
        });
      }
    }

    // Re-evaluate full state at end of iteration
    state = await evaluateModelState(currentText, rules, thresholds, options.clashOptions, options.useZ3);

    if (isConverged(state.snapshot)) {
      return {
        repairedText: currentText,
        patchesApplied,
        before,
        after: state.snapshot,
        converged: true,
        iterations,
      };
    }

    if (iterPatchCount === 0) {
      break;
    }
  }

  return {
    repairedText: currentText,
    patchesApplied,
    before,
    after: state.snapshot,
    converged: isConverged(state.snapshot),
    iterations,
  };
}
