// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Semantic IFC Model Diff & buildingSMART BCF 2.1 Exporter.
 *
 * Performs `GlobalId`-based semantic diffing across two IFC SPF documents
 * (completely immune to `#id` renumbering), reporting added/removed/modified
 * elements, 3D AABB & volume geometry deltas, `Pset_*` / `Qto_*` property
 * diffs, and newly introduced vs resolved 3D clashes & verification witnesses.
 *
 * Also exports clash and verification findings into buildingSMART **BCF 2.1**
 * XML archives (`.bcfzip`) using a zero-dependency pure-TypeScript ZIP store
 * writer with IEEE 802.3 CRC-32 checksums.
 */

import { encodeRgbaToPng, renderMeshOrthographicPng } from "@modelscript/cad/png-rasterizer";
import { indexIfcDocument } from "./indexing.js";
import { buildZipArchive } from "./interop/zip-utils.js";
import { detectIfcClashes } from "./lints/clash-clearance.js";
import { compileIfcDocument } from "./tessellator.js";
import type {
  IfcClashReportItem,
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcParamValue,
  IfcPropertySet,
  IfcQuantitySet,
  IfcSerializedMesh,
  IfcVerificationWitness,
} from "./types.js";
import { verifyIfcBuildingCodes, verifyIfcBuildingCodesSync } from "./verification/code-verifier.js";

// ---------------------------------------------------------------------------
// Semantic Diff Types
// ---------------------------------------------------------------------------

export interface IfcAabb {
  min: [number, number, number];
  max: [number, number, number];
}

export interface IfcElementSnapshot {
  globalId: string;
  entityId: number;
  ifcType: string;
  name: string;
  storeyName?: string | undefined;
  storeyGlobalId?: string | undefined;
  aabb?: IfcAabb | undefined;
  volumeM3?: number | undefined;
}

export interface IfcAttributeDiff {
  attribute: string;
  baseValue: string | number | boolean | null;
  headValue: string | number | boolean | null;
}

export interface IfcGeometryDelta {
  changed: boolean;
  baseAabb?: IfcAabb | undefined;
  headAabb?: IfcAabb | undefined;
  centroidDelta: [number, number, number];
  translationDistanceM: number;
  baseVolumeM3?: number | undefined;
  headVolumeM3?: number | undefined;
  volumeDeltaM3: number;
}

export interface IfcPropertyDiff {
  kind: "added" | "removed" | "modified";
  psetName: string;
  propertyName: string;
  baseValue?: string | number | boolean | null | undefined;
  headValue?: string | number | boolean | null | undefined;
}

export interface IfcQuantityDiff {
  kind: "added" | "removed" | "modified";
  qsetName: string;
  quantityName: string;
  baseValue?: number | undefined;
  headValue?: number | undefined;
  unit?: string | undefined;
}

export interface IfcModifiedElementDiff {
  globalId: string;
  ifcType: string;
  name: string;
  baseEntityId: number;
  headEntityId: number;
  attributeDiffs: IfcAttributeDiff[];
  geometryDelta: IfcGeometryDelta;
  psetDiffs: IfcPropertyDiff[];
  qtoDiffs: IfcQuantityDiff[];
}

export interface IfcWitnessDiffItem {
  ruleId: string;
  category: IfcVerificationWitness["category"];
  statusChange: "regressed" | "resolved" | "unchanged";
  basePassed: boolean;
  headPassed: boolean;
  baseMessage: string;
  headMessage: string;
  newlyFlaggedGlobalIds: string[];
  resolvedGlobalIds: string[];
}

export interface IfcComplianceDiff {
  introducedClashes: IfcClashReportItem[];
  resolvedClashes: IfcClashReportItem[];
  persistingClashes: IfcClashReportItem[];
  witnessDiffs: IfcWitnessDiffItem[];
  newlyFailedWitnesses: IfcVerificationWitness[];
  resolvedWitnesses: IfcVerificationWitness[];
}

export interface IfcSemanticDiffReport {
  baseSchema: string;
  headSchema: string;
  added: IfcElementSnapshot[];
  removed: IfcElementSnapshot[];
  modified: IfcModifiedElementDiff[];
  unchangedCount: number;
  complianceDiff?: IfcComplianceDiff | undefined;
  summary: string;
}

export interface DiffIfcModelsOptions {
  /** Also diff 3D geometric clashes and formal building-code verification witnesses (default: `true`). */
  runComplianceDiff?: boolean | undefined;
}

// ---------------------------------------------------------------------------
// Semantic Element Extraction & Geometry Volume Helpers
// ---------------------------------------------------------------------------

const GEOM_TOLERANCE = 1e-4;

const IGNORED_DIFF_ENTITY_TYPES = new Set<string>(["IFCPROPERTYSET", "IFCELEMENTQUANTITY", "IFCOWNERHISTORY"]);

function isDiffableRootEntity(ent: IfcEntityRecord): boolean {
  const guidArg = ent.args[0];
  if (!guidArg || guidArg.kind !== "string" || guidArg.value.trim().length === 0) {
    return false;
  }
  const upper = ent.type.toUpperCase();
  if (upper.startsWith("IFCREL")) return false;
  if (IGNORED_DIFF_ENTITY_TYPES.has(upper)) return false;
  return true;
}

function unwrapScalar(val: IfcParamValue | undefined): string | number | boolean | null {
  if (!val) return null;
  if (val.kind === "string") return val.value;
  if (val.kind === "number") return val.value;
  if (val.kind === "enum") {
    const u = val.value.toUpperCase();
    if (u === "T" || u === "TRUE") return true;
    if (u === "F" || u === "FALSE") return false;
    return val.value;
  }
  if (val.kind === "typed") return unwrapScalar(val.value);
  return null;
}

function getEntityGlobalId(ent: IfcEntityRecord): string {
  const s = unwrapScalar(ent.args[0]);
  return typeof s === "string" ? s : "";
}

function getEntityName(ent: IfcEntityRecord): string {
  const s = unwrapScalar(ent.args[2]);
  return typeof s === "string" && s.length > 0 ? s : `${ent.type}_${ent.id}`;
}

function computeMeshSignedVolume(mesh: IfcSerializedMesh): number {
  const verts = mesh.vertices;
  const idxs = mesh.indices;
  if (verts.length >= 9 && idxs.length >= 3) {
    let vol6 = 0;
    for (let i = 0; i + 2 < idxs.length; i += 3) {
      const i0 = idxs[i]! * 3;
      const i1 = idxs[i + 1]! * 3;
      const i2 = idxs[i + 2]! * 3;
      const ax = verts[i0] ?? 0;
      const ay = verts[i0 + 1] ?? 0;
      const az = verts[i0 + 2] ?? 0;
      const bx = verts[i1] ?? 0;
      const by = verts[i1 + 1] ?? 0;
      const bz = verts[i1 + 2] ?? 0;
      const cx = verts[i2] ?? 0;
      const cy = verts[i2 + 1] ?? 0;
      const cz = verts[i2 + 2] ?? 0;
      vol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    }
    const v = Math.abs(vol6) / 6;
    if (Number.isFinite(v) && v > 0) return Math.round(v * 1e6) / 1e6;
  }
  const dx = Math.max(0, mesh.aabb.max[0] - mesh.aabb.min[0]);
  const dy = Math.max(0, mesh.aabb.max[1] - mesh.aabb.min[1]);
  const dz = Math.max(0, mesh.aabb.max[2] - mesh.aabb.min[2]);
  return Math.round(dx * dy * dz * 1e6) / 1e6;
}

function aabbCentroid(aabb: IfcAabb): [number, number, number] {
  return [0.5 * (aabb.min[0] + aabb.max[0]), 0.5 * (aabb.min[1] + aabb.max[1]), 0.5 * (aabb.min[2] + aabb.max[2])];
}

function aabbsDiffer(a: IfcAabb, b: IfcAabb): boolean {
  for (let i = 0; i < 3; i++) {
    if (Math.abs(a.min[i]! - b.min[i]!) > GEOM_TOLERANCE) return true;
    if (Math.abs(a.max[i]! - b.max[i]!) > GEOM_TOLERANCE) return true;
  }
  return false;
}

interface SemanticRecord {
  entity: IfcEntityRecord;
  globalId: string;
  ifcType: string;
  name: string;
  storeyName?: string | undefined;
  storeyGlobalId?: string | undefined;
  scalarAttributes: Record<string, string | number | boolean | null>;
  psets: Map<string, Map<string, string | number | boolean | null>>;
  qtos: Map<string, Map<string, { value: number; unit?: string | undefined }>>;
  mesh?: IfcSerializedMesh | undefined;
  aabb?: IfcAabb | undefined;
  volumeM3?: number | undefined;
}

function extractScalarAttributes(
  index: IfcDocumentIndex,
  ent: IfcEntityRecord,
): {
  attrs: Record<string, string | number | boolean | null>;
  storeyName?: string | undefined;
  storeyGlobalId?: string | undefined;
} {
  const storeyId = index.containedInStoreyByElementId.get(ent.id);
  const storeyEnt = storeyId !== undefined ? index.entitiesById.get(storeyId) : undefined;
  const storeyName = storeyEnt ? getEntityName(storeyEnt) : undefined;
  const storeyGlobalId = storeyEnt ? getEntityGlobalId(storeyEnt) : undefined;

  const mats = index.materialsByElementId.get(ent.id) ?? [];
  const attrs: Record<string, string | number | boolean | null> = {
    ifcType: ent.type.toUpperCase(),
    name: unwrapScalar(ent.args[2]),
    description: unwrapScalar(ent.args[3]),
    objectType: unwrapScalar(ent.args[4]),
    tag: unwrapScalar(ent.args[7]),
    storeyGlobalId: storeyGlobalId ?? null,
    materials: mats.length > 0 ? [...mats].sort().join("|") : null,
  };

  // Capture non-reference semantic args at indices >= 8 (e.g. door/window dimensions, predefined type, elevation)
  for (let i = 8; i < ent.args.length; i++) {
    const arg = ent.args[i];
    if (!arg || arg.kind === "ref" || arg.kind === "list") continue;
    const scalar = unwrapScalar(arg);
    if (scalar !== null) {
      attrs[`arg_${i}`] = scalar;
    }
  }

  return { attrs, storeyName, storeyGlobalId };
}

function normalizePsets(
  psets: readonly IfcPropertySet[] | undefined,
): Map<string, Map<string, string | number | boolean | null>> {
  const out = new Map<string, Map<string, string | number | boolean | null>>();
  if (!psets) return out;
  for (const pset of psets) {
    let pMap = out.get(pset.name);
    if (!pMap) {
      pMap = new Map<string, string | number | boolean | null>();
      out.set(pset.name, pMap);
    }
    for (const [propKey, propVal] of Object.entries(pset.properties)) {
      const name = propVal.name || propKey;
      pMap.set(name, propVal.value);
    }
  }
  return out;
}

function normalizeQtos(
  qtos: readonly IfcQuantitySet[] | undefined,
): Map<string, Map<string, { value: number; unit?: string | undefined }>> {
  const out = new Map<string, Map<string, { value: number; unit?: string | undefined }>>();
  if (!qtos) return out;
  for (const qset of qtos) {
    let qMap = out.get(qset.name);
    if (!qMap) {
      qMap = new Map<string, { value: number; unit?: string | undefined }>();
      out.set(qset.name, qMap);
    }
    for (const [qKey, qVal] of Object.entries(qset.quantities)) {
      const name = qVal.name || qKey;
      qMap.set(name, { value: qVal.value, unit: qVal.unit });
    }
  }
  return out;
}

function buildSemanticMap(index: IfcDocumentIndex, meshes: readonly IfcSerializedMesh[]): Map<string, SemanticRecord> {
  const meshById = new Map<number, IfcSerializedMesh>();
  const meshByGuid = new Map<string, IfcSerializedMesh>();
  for (const m of meshes) {
    meshById.set(m.id, m);
    if (m.globalId) meshByGuid.set(m.globalId, m);
  }

  const map = new Map<string, SemanticRecord>();
  for (const ent of index.entities) {
    if (!isDiffableRootEntity(ent)) continue;
    const globalId = getEntityGlobalId(ent);
    if (!globalId || map.has(globalId)) continue;

    const { attrs, storeyName, storeyGlobalId } = extractScalarAttributes(index, ent);
    const mesh = meshById.get(ent.id) ?? meshByGuid.get(globalId);
    const aabb = mesh
      ? {
          min: [...mesh.aabb.min] as [number, number, number],
          max: [...mesh.aabb.max] as [number, number, number],
        }
      : undefined;
    const volumeM3 = mesh ? computeMeshSignedVolume(mesh) : undefined;

    map.set(globalId, {
      entity: ent,
      globalId,
      ifcType: ent.type,
      name: getEntityName(ent),
      storeyName,
      storeyGlobalId,
      scalarAttributes: attrs,
      psets: normalizePsets(index.propertySetsByElementId.get(ent.id)),
      qtos: normalizeQtos(index.quantitiesByElementId.get(ent.id)),
      mesh,
      aabb,
      volumeM3,
    });
  }

  return map;
}

function diffAttributes(
  baseAttrs: Record<string, string | number | boolean | null>,
  headAttrs: Record<string, string | number | boolean | null>,
): IfcAttributeDiff[] {
  const keys = new Set<string>([...Object.keys(baseAttrs), ...Object.keys(headAttrs)]);
  const diffs: IfcAttributeDiff[] = [];
  for (const k of Array.from(keys).sort()) {
    const bv = baseAttrs[k] ?? null;
    const hv = headAttrs[k] ?? null;
    if (typeof bv === "number" && typeof hv === "number") {
      if (Math.abs(bv - hv) > 1e-6) {
        diffs.push({ attribute: k, baseValue: bv, headValue: hv });
      }
    } else if (bv !== hv) {
      diffs.push({ attribute: k, baseValue: bv, headValue: hv });
    }
  }
  return diffs;
}

function diffPsets(
  basePsets: Map<string, Map<string, string | number | boolean | null>>,
  headPsets: Map<string, Map<string, string | number | boolean | null>>,
): IfcPropertyDiff[] {
  const diffs: IfcPropertyDiff[] = [];
  const psetNames = new Set<string>([...basePsets.keys(), ...headPsets.keys()]);
  for (const psetName of Array.from(psetNames).sort()) {
    const bMap = basePsets.get(psetName);
    const hMap = headPsets.get(psetName);
    const propNames = new Set<string>([...(bMap ? bMap.keys() : []), ...(hMap ? hMap.keys() : [])]);
    for (const propName of Array.from(propNames).sort()) {
      const hasB = bMap?.has(propName) ?? false;
      const hasH = hMap?.has(propName) ?? false;
      const bVal = bMap?.get(propName);
      const hVal = hMap?.get(propName);
      if (!hasB && hasH) {
        diffs.push({ kind: "added", psetName, propertyName: propName, headValue: hVal });
      } else if (hasB && !hasH) {
        diffs.push({ kind: "removed", psetName, propertyName: propName, baseValue: bVal });
      } else if (typeof bVal === "number" && typeof hVal === "number") {
        if (Math.abs(bVal - hVal) > 1e-6) {
          diffs.push({
            kind: "modified",
            psetName,
            propertyName: propName,
            baseValue: bVal,
            headValue: hVal,
          });
        }
      } else if (bVal !== hVal) {
        diffs.push({
          kind: "modified",
          psetName,
          propertyName: propName,
          baseValue: bVal,
          headValue: hVal,
        });
      }
    }
  }
  return diffs;
}

function diffQtos(
  baseQtos: Map<string, Map<string, { value: number; unit?: string | undefined }>>,
  headQtos: Map<string, Map<string, { value: number; unit?: string | undefined }>>,
): IfcQuantityDiff[] {
  const diffs: IfcQuantityDiff[] = [];
  const qsetNames = new Set<string>([...baseQtos.keys(), ...headQtos.keys()]);
  for (const qsetName of Array.from(qsetNames).sort()) {
    const bMap = baseQtos.get(qsetName);
    const hMap = headQtos.get(qsetName);
    const qNames = new Set<string>([...(bMap ? bMap.keys() : []), ...(hMap ? hMap.keys() : [])]);
    for (const quantityName of Array.from(qNames).sort()) {
      const bVal = bMap?.get(quantityName);
      const hVal = hMap?.get(quantityName);
      if (!bVal && hVal) {
        diffs.push({
          kind: "added",
          qsetName,
          quantityName,
          headValue: hVal.value,
          unit: hVal.unit,
        });
      } else if (bVal && !hVal) {
        diffs.push({
          kind: "removed",
          qsetName,
          quantityName,
          baseValue: bVal.value,
          unit: bVal.unit,
        });
      } else if (bVal && hVal) {
        if (Math.abs(bVal.value - hVal.value) > 1e-6 || bVal.unit !== hVal.unit) {
          diffs.push({
            kind: "modified",
            qsetName,
            quantityName,
            baseValue: bVal.value,
            headValue: hVal.value,
            unit: hVal.unit ?? bVal.unit,
          });
        }
      }
    }
  }
  return diffs;
}

function computeGeometryDelta(baseRec: SemanticRecord, headRec: SemanticRecord): IfcGeometryDelta {
  const bAabb = baseRec.aabb;
  const hAabb = headRec.aabb;
  const bVol = baseRec.volumeM3;
  const hVol = headRec.volumeM3;

  if (!bAabb && !hAabb) {
    return {
      changed: false,
      centroidDelta: [0, 0, 0],
      translationDistanceM: 0,
      volumeDeltaM3: 0,
    };
  }
  if (!bAabb || !hAabb) {
    return {
      changed: true,
      baseAabb: bAabb,
      headAabb: hAabb,
      centroidDelta: [0, 0, 0],
      translationDistanceM: 0,
      baseVolumeM3: bVol,
      headVolumeM3: hVol,
      volumeDeltaM3: (hVol ?? 0) - (bVol ?? 0),
    };
  }

  const cB = aabbCentroid(bAabb);
  const cH = aabbCentroid(hAabb);
  const dx = Math.round((cH[0] - cB[0]) * 1e6) / 1e6;
  const dy = Math.round((cH[1] - cB[1]) * 1e6) / 1e6;
  const dz = Math.round((cH[2] - cB[2]) * 1e6) / 1e6;
  const translationDistanceM = Math.round(Math.hypot(dx, dy, dz) * 1e6) / 1e6;
  const volumeDeltaM3 = Math.round(((hVol ?? 0) - (bVol ?? 0)) * 1e6) / 1e6;
  const changed = aabbsDiffer(bAabb, hAabb) || Math.abs(volumeDeltaM3) > GEOM_TOLERANCE;

  return {
    changed,
    baseAabb: bAabb,
    headAabb: hAabb,
    centroidDelta: [dx, dy, dz],
    translationDistanceM,
    baseVolumeM3: bVol,
    headVolumeM3: hVol,
    volumeDeltaM3,
  };
}

function clashSemanticKey(c: IfcClashReportItem): string {
  const aKey = c.elementA.globalId || `${c.elementA.ifcType}:${c.elementA.name}`;
  const bKey = c.elementB.globalId || `${c.elementB.ifcType}:${c.elementB.name}`;
  return aKey < bKey ? `${c.kind}|${aKey}|${bKey}` : `${c.kind}|${bKey}|${aKey}`;
}

function computeComplianceDiff(
  baseIndex: IfcDocumentIndex,
  baseMeshes: IfcSerializedMesh[],
  headIndex: IfcDocumentIndex,
  headMeshes: IfcSerializedMesh[],
  baseWitnesses: IfcVerificationWitness[],
  headWitnesses: IfcVerificationWitness[],
): IfcComplianceDiff {
  const baseClashes = detectIfcClashes(baseMeshes, { index: baseIndex });
  const headClashes = detectIfcClashes(headMeshes, { index: headIndex });

  const baseClashKeys = new Set(baseClashes.map(clashSemanticKey));
  const headClashKeys = new Set(headClashes.map(clashSemanticKey));

  const introducedClashes = headClashes.filter((c) => !baseClashKeys.has(clashSemanticKey(c)));
  const resolvedClashes = baseClashes.filter((c) => !headClashKeys.has(clashSemanticKey(c)));
  const persistingClashes = headClashes.filter((c) => baseClashKeys.has(clashSemanticKey(c)));

  const baseWitnessMap = new Map(baseWitnesses.map((w) => [w.ruleId, w]));
  const headWitnessMap = new Map(headWitnesses.map((w) => [w.ruleId, w]));
  const allRuleIds = Array.from(new Set([...baseWitnessMap.keys(), ...headWitnessMap.keys()])).sort();

  const witnessDiffs: IfcWitnessDiffItem[] = [];
  const newlyFailedWitnesses: IfcVerificationWitness[] = [];
  const resolvedWitnesses: IfcVerificationWitness[] = [];

  for (const ruleId of allRuleIds) {
    const bw = baseWitnessMap.get(ruleId);
    const hw = headWitnessMap.get(ruleId);
    const basePassed = bw ? bw.passed : true;
    const headPassed = hw ? hw.passed : true;
    const baseGuids = new Set(bw?.globalIds ?? []);
    const headGuids = new Set(hw?.globalIds ?? []);

    const newlyFlaggedGlobalIds = Array.from(headGuids).filter((g) => !baseGuids.has(g));
    const resolvedGlobalIds = Array.from(baseGuids).filter((g) => !headGuids.has(g));

    let statusChange: IfcWitnessDiffItem["statusChange"] = "unchanged";
    if (basePassed && !headPassed) {
      statusChange = "regressed";
      if (hw) newlyFailedWitnesses.push(hw);
    } else if (!basePassed && headPassed) {
      statusChange = "resolved";
      if (bw) resolvedWitnesses.push(bw);
    }

    witnessDiffs.push({
      ruleId,
      category: hw?.category ?? bw?.category ?? "egress",
      statusChange,
      basePassed,
      headPassed,
      baseMessage: bw?.message ?? "Not evaluated",
      headMessage: hw?.message ?? "Not evaluated",
      newlyFlaggedGlobalIds,
      resolvedGlobalIds,
    });
  }

  return {
    introducedClashes,
    resolvedClashes,
    persistingClashes,
    witnessDiffs,
    newlyFailedWitnesses,
    resolvedWitnesses,
  };
}

function toSnapshot(rec: SemanticRecord): IfcElementSnapshot {
  return {
    globalId: rec.globalId,
    entityId: rec.entity.id,
    ifcType: rec.ifcType,
    name: rec.name,
    storeyName: rec.storeyName,
    storeyGlobalId: rec.storeyGlobalId,
    aabb: rec.aabb,
    volumeM3: rec.volumeM3,
  };
}

function assembleSemanticDiffReport(
  baseIndex: IfcDocumentIndex,
  baseMeshes: IfcSerializedMesh[],
  headIndex: IfcDocumentIndex,
  headMeshes: IfcSerializedMesh[],
  complianceDiff?: IfcComplianceDiff,
): IfcSemanticDiffReport {
  const baseMap = buildSemanticMap(baseIndex, baseMeshes);
  const headMap = buildSemanticMap(headIndex, headMeshes);

  const added: IfcElementSnapshot[] = [];
  const removed: IfcElementSnapshot[] = [];
  const modified: IfcModifiedElementDiff[] = [];
  let unchangedCount = 0;

  for (const [guid, headRec] of headMap) {
    if (!baseMap.has(guid)) {
      added.push(toSnapshot(headRec));
    }
  }

  for (const [guid, baseRec] of baseMap) {
    const headRec = headMap.get(guid);
    if (!headRec) {
      removed.push(toSnapshot(baseRec));
      continue;
    }

    const attributeDiffs = diffAttributes(baseRec.scalarAttributes, headRec.scalarAttributes);
    const geometryDelta = computeGeometryDelta(baseRec, headRec);
    const psetDiffs = diffPsets(baseRec.psets, headRec.psets);
    const qtoDiffs = diffQtos(baseRec.qtos, headRec.qtos);

    if (attributeDiffs.length === 0 && !geometryDelta.changed && psetDiffs.length === 0 && qtoDiffs.length === 0) {
      unchangedCount++;
    } else {
      modified.push({
        globalId: guid,
        ifcType: headRec.ifcType,
        name: headRec.name,
        baseEntityId: baseRec.entity.id,
        headEntityId: headRec.entity.id,
        attributeDiffs,
        geometryDelta,
        psetDiffs,
        qtoDiffs,
      });
    }
  }

  added.sort((a, b) => a.globalId.localeCompare(b.globalId));
  removed.sort((a, b) => a.globalId.localeCompare(b.globalId));
  modified.sort((a, b) => a.globalId.localeCompare(b.globalId));

  const summary =
    `Semantic IFC diff: +${added.length} added, -${removed.length} removed, ` +
    `~${modified.length} modified, ${unchangedCount} unchanged` +
    (complianceDiff
      ? ` (+${complianceDiff.introducedClashes.length}/-${complianceDiff.resolvedClashes.length} clashes, ` +
        `+${complianceDiff.newlyFailedWitnesses.length}/-${complianceDiff.resolvedWitnesses.length} code failures)`
      : "") +
    ".";

  return {
    baseSchema: baseIndex.schema,
    headSchema: headIndex.schema,
    added,
    removed,
    modified,
    unchangedCount,
    complianceDiff,
    summary,
  };
}

/**
 * Performs a semantic `GlobalId`-based diff between two IFC SPF model strings,
 * immune to `#id` renumbering, including 3D geometry deltas, `Pset_*`/`Qto_*`
 * diffs, and clash/compliance verification diffs.
 */
export async function diffIfcModels(
  baseText: string,
  headText: string,
  options?: DiffIfcModelsOptions,
): Promise<IfcSemanticDiffReport> {
  const baseIndex = indexIfcDocument(baseText);
  const headIndex = indexIfcDocument(headText);
  const baseMeshes = compileIfcDocument(baseIndex, { applyVoids: true });
  const headMeshes = compileIfcDocument(headIndex, { applyVoids: true });

  let complianceDiff: IfcComplianceDiff | undefined;
  if (options?.runComplianceDiff !== false) {
    const [baseWitnesses, headWitnesses] = await Promise.all([
      verifyIfcBuildingCodes(baseIndex),
      verifyIfcBuildingCodes(headIndex),
    ]);
    complianceDiff = computeComplianceDiff(baseIndex, baseMeshes, headIndex, headMeshes, baseWitnesses, headWitnesses);
  }

  return assembleSemanticDiffReport(baseIndex, baseMeshes, headIndex, headMeshes, complianceDiff);
}

/**
 * Synchronous deterministic semantic IFC diff using the analytical SMT-LIB
 * evaluator fallback when `runComplianceDiff !== false`.
 */
export function diffIfcModelsSync(
  baseText: string,
  headText: string,
  options?: DiffIfcModelsOptions,
): IfcSemanticDiffReport {
  const baseIndex = indexIfcDocument(baseText);
  const headIndex = indexIfcDocument(headText);
  const baseMeshes = compileIfcDocument(baseIndex, { applyVoids: true });
  const headMeshes = compileIfcDocument(headIndex, { applyVoids: true });

  let complianceDiff: IfcComplianceDiff | undefined;
  if (options?.runComplianceDiff !== false) {
    const baseWitnesses = verifyIfcBuildingCodesSync(baseIndex);
    const headWitnesses = verifyIfcBuildingCodesSync(headIndex);
    complianceDiff = computeComplianceDiff(baseIndex, baseMeshes, headIndex, headMeshes, baseWitnesses, headWitnesses);
  }

  return assembleSemanticDiffReport(baseIndex, baseMeshes, headIndex, headMeshes, complianceDiff);
}

// ---------------------------------------------------------------------------
// buildingSMART BCF 2.1 / 3.0 XML & ZIP Writer (DEFLATE / STORE + PNG Snapshots)
// ---------------------------------------------------------------------------

export interface ExportBcfOptions {
  projectName?: string | undefined;
  index?: IfcDocumentIndex | undefined;
  meshes?: readonly IfcSerializedMesh[] | undefined;
  author?: string | undefined;
  includePassedWitnesses?: boolean | undefined;
  /** BCF XML specification version (`"2.1"` default for backward compatibility, or `"3.0"`). */
  version?: "2.1" | "3.0" | undefined;
  /** PKZIP compression method (defaults to `"deflate"` for BCF 3.0, `"store"` for BCF 2.1). */
  compression?: "deflate" | "store" | undefined;
  /** Whether to render `<guid>/snapshot.png` orthographic thumbnails (defaults to `true` for BCF 3.0). */
  includeSnapshots?: boolean | undefined;
}

export interface ExportBcfResult {
  files: Map<string, Uint8Array>;
  bcfZip: Uint8Array;
  topicCount: number;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function fnv1a32(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function deterministicUuidV4(seedKey: string): string {
  const a = fnv1a32(`${seedKey}:0`, 0x811c9dc5);
  const b = fnv1a32(`${seedKey}:1`, 0x9e3779b9);
  const c = fnv1a32(`${seedKey}:2`, 0x85ebca6b);
  const d = fnv1a32(`${seedKey}:3`, 0xc2b2ae35);

  const bytes = new Uint8Array(16);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, a, false);
  dv.setUint32(4, b, false);
  dv.setUint32(8, c, false);
  dv.setUint32(12, d, false);

  bytes[6] = (bytes[6]! & 0x0f) | 0x40; // UUID v4
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant

  const hex = Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalize3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return [0, 1, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

interface CameraSpec {
  viewPoint: [number, number, number];
  direction: [number, number, number];
  upVector: [number, number, number];
  fieldOfView: number;
}

function computePerspectiveCameraForAabb(aabb: IfcAabb): CameraSpec {
  const target = aabbCentroid(aabb);
  const dx = aabb.max[0] - aabb.min[0];
  const dy = aabb.max[1] - aabb.min[1];
  const dz = aabb.max[2] - aabb.min[2];
  const diag = Math.hypot(dx, dy, dz);
  const dist = Math.max(3.5, diag * 1.8);

  const isoDir = normalize3([1, -1, 0.75]);
  const viewPoint: [number, number, number] = [
    Math.round((target[0] + isoDir[0] * dist) * 1e4) / 1e4,
    Math.round((target[1] + isoDir[1] * dist) * 1e4) / 1e4,
    Math.round((target[2] + isoDir[2] * dist) * 1e4) / 1e4,
  ];
  const direction = normalize3([target[0] - viewPoint[0], target[1] - viewPoint[1], target[2] - viewPoint[2]]);
  const worldUp: [number, number, number] = [0, 0, 1];
  const right = normalize3(cross3(direction, worldUp));
  const upVector = normalize3(cross3(right, direction));

  return {
    viewPoint,
    direction: [
      Math.round(direction[0] * 1e6) / 1e6,
      Math.round(direction[1] * 1e6) / 1e6,
      Math.round(direction[2] * 1e6) / 1e6,
    ],
    upVector: [
      Math.round(upVector[0] * 1e6) / 1e6,
      Math.round(upVector[1] * 1e6) / 1e6,
      Math.round(upVector[2] * 1e6) / 1e6,
    ],
    fieldOfView: 60,
  };
}

function buildBcfVersionXml(version: "2.1" | "3.0"): string {
  if (version === "3.0") {
    return [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<Version VersionId="3.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="https://raw.githubusercontent.com/buildingSMART/BCF-XML/release_3_0/Schemas/version.xsd">`,
      `</Version>`,
      ``,
    ].join("\n");
  }
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Version VersionId="2.1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="https://raw.githubusercontent.com/buildingSMART/BCF-XML/release_2_1/Schemas/version.xsd">`,
    `  <DetailedVersion>2.1</DetailedVersion>`,
    `</Version>`,
    ``,
  ].join("\n");
}

function buildBcf3ExtensionsXml(topics: readonly BcfTopicInput[]): string {
  const topicTypes = Array.from(new Set(["Clash", "Clearance", ...topics.map((t) => t.topicType)]));
  const priorities = Array.from(new Set(["High", "Normal", "Low", ...topics.map((t) => t.priority)]));
  const labels = Array.from(new Set(topics.flatMap((t) => t.labels)));
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Extensions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="https://raw.githubusercontent.com/buildingSMART/BCF-XML/release_3_0/Schemas/extensions.xsd">`,
    `  <TopicTypes>`,
    ...topicTypes.map((tt) => `    <TopicType>${escapeXml(tt)}</TopicType>`),
    `  </TopicTypes>`,
    `  <TopicStatuses>`,
    `    <TopicStatus>Open</TopicStatus>`,
    `    <TopicStatus>In Progress</TopicStatus>`,
    `    <TopicStatus>Closed</TopicStatus>`,
    `  </TopicStatuses>`,
    `  <Priorities>`,
    ...priorities.map((p) => `    <Priority>${escapeXml(p)}</Priority>`),
    `  </Priorities>`,
    `  <TopicLabels>`,
    ...labels.map((l) => `    <TopicLabel>${escapeXml(l)}</TopicLabel>`),
    `  </TopicLabels>`,
    `</Extensions>`,
    ``,
  ].join("\n");
}

interface BcfTopicInput {
  topicGuid: string;
  viewpointGuid: string;
  index: number;
  topicType: string;
  priority: string;
  title: string;
  description: string;
  labels: string[];
  ifcGuids: string[];
  aabb: IfcAabb;
  projectGuid?: string | undefined;
  projectName: string;
  author: string;
  timestamp: string;
  hasSnapshot?: boolean | undefined;
}

function buildMarkupBcfXml(t: BcfTopicInput, version: "2.1" | "3.0"): string {
  const labelsXml =
    t.labels.length > 0
      ? `    <Labels>\n${t.labels.map((l) => `      <Label>${escapeXml(l)}</Label>`).join("\n")}\n    </Labels>`
      : "";
  const ifcProjectAttr = t.projectGuid ? ` IfcProject="${escapeXml(t.projectGuid)}"` : "";
  const snapshotLine = t.hasSnapshot ? `      <Snapshot>snapshot.png</Snapshot>` : "";

  if (version === "3.0") {
    return [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<Markup xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="https://raw.githubusercontent.com/buildingSMART/BCF-XML/release_3_0/Schemas/markup.xsd">`,
      `  <Header>`,
      `    <Files>`,
      `      <File${ifcProjectAttr} IsExternal="true">`,
      `        <Filename>${escapeXml(t.projectName)}</Filename>`,
      `        <Date>${escapeXml(t.timestamp)}</Date>`,
      `      </File>`,
      `    </Files>`,
      `  </Header>`,
      `  <Topic Guid="${escapeXml(t.topicGuid)}" TopicType="${escapeXml(t.topicType)}" TopicStatus="Open">`,
      `    <Title>${escapeXml(t.title)}</Title>`,
      `    <Priority>${escapeXml(t.priority)}</Priority>`,
      `    <Index>${t.index}</Index>`,
      ...(labelsXml ? [labelsXml] : []),
      `    <CreationDate>${escapeXml(t.timestamp)}</CreationDate>`,
      `    <CreationAuthor>${escapeXml(t.author)}</CreationAuthor>`,
      `    <Description>${escapeXml(t.description)}</Description>`,
      `    <Viewpoints>`,
      `      <ViewPoint Guid="${escapeXml(t.viewpointGuid)}">`,
      `        <Viewpoint>viewpoint.bcfv</Viewpoint>`,
      ...(snapshotLine ? [snapshotLine] : []),
      `      </ViewPoint>`,
      `    </Viewpoints>`,
      `  </Topic>`,
      `</Markup>`,
      ``,
    ].join("\n");
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Markup xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="https://raw.githubusercontent.com/buildingSMART/BCF-XML/release_2_1/Schemas/markup.xsd">`,
    `  <Header>`,
    `    <File${ifcProjectAttr} isExternal="true">`,
    `      <Filename>${escapeXml(t.projectName)}</Filename>`,
    `      <Date>${escapeXml(t.timestamp)}</Date>`,
    `    </File>`,
    `  </Header>`,
    `  <Topic Guid="${escapeXml(t.topicGuid)}" TopicType="${escapeXml(t.topicType)}" TopicStatus="Open">`,
    `    <Title>${escapeXml(t.title)}</Title>`,
    `    <Priority>${escapeXml(t.priority)}</Priority>`,
    `    <Index>${t.index}</Index>`,
    `    <CreationDate>${escapeXml(t.timestamp)}</CreationDate>`,
    `    <CreationAuthor>${escapeXml(t.author)}</CreationAuthor>`,
    `    <Description>${escapeXml(t.description)}</Description>`,
    ...(labelsXml ? [labelsXml] : []),
    `  </Topic>`,
    `  <Viewpoints Guid="${escapeXml(t.viewpointGuid)}">`,
    `    <Viewpoint>viewpoint.bcfv</Viewpoint>`,
    ...(t.hasSnapshot ? [`    <Snapshot>snapshot.png</Snapshot>`] : []),
    `  </Viewpoints>`,
    `</Markup>`,
    ``,
  ].join("\n");
}

function buildViewpointBcfvXml(t: BcfTopicInput, version: "2.1" | "3.0"): string {
  const cam = computePerspectiveCameraForAabb(t.aabb);
  const compLines = t.ifcGuids.map((g) => `        <Component IfcGuid="${escapeXml(g)}" />`);
  const schemaLoc =
    version === "3.0"
      ? "https://raw.githubusercontent.com/buildingSMART/BCF-XML/release_3_0/Schemas/visinfo.xsd"
      : "https://raw.githubusercontent.com/buildingSMART/BCF-XML/release_2_1/Schemas/visinfo.xsd";

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<VisualizationInfo Guid="${escapeXml(t.viewpointGuid)}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="${schemaLoc}">`,
    `  <Components>`,
    `    <Selection>`,
    ...compLines,
    `    </Selection>`,
    `  </Components>`,
    `  <PerspectiveCamera>`,
    `    <CameraViewPoint>`,
    `      <X>${cam.viewPoint[0]}</X>`,
    `      <Y>${cam.viewPoint[1]}</Y>`,
    `      <Z>${cam.viewPoint[2]}</Z>`,
    `    </CameraViewPoint>`,
    `    <CameraDirection>`,
    `      <X>${cam.direction[0]}</X>`,
    `      <Y>${cam.direction[1]}</Y>`,
    `      <Z>${cam.direction[2]}</Z>`,
    `    </CameraDirection>`,
    `    <CameraUpVector>`,
    `      <X>${cam.upVector[0]}</X>`,
    `      <Y>${cam.upVector[1]}</Y>`,
    `      <Z>${cam.upVector[2]}</Z>`,
    `    </CameraUpVector>`,
    `    <FieldOfView>${cam.fieldOfView}</FieldOfView>`,
    `  </PerspectiveCamera>`,
    `</VisualizationInfo>`,
    ``,
  ].join("\n");
}

function renderTopicSnapshotPng(
  targetMeshes: readonly IfcSerializedMesh[],
  fallbackMeshes: readonly IfcSerializedMesh[],
): Uint8Array {
  const sourceMeshes = targetMeshes.length > 0 ? targetMeshes : fallbackMeshes;
  let totalVerts = 0;
  let totalIdx = 0;
  for (const m of sourceMeshes) {
    totalVerts += m.vertices.length;
    totalIdx += m.indices.length;
  }

  if (totalVerts === 0 || totalIdx === 0) {
    const w = 200;
    const h = 150;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 15;
      rgba[i + 1] = 23;
      rgba[i + 2] = 42;
      rgba[i + 3] = 255;
    }
    return encodeRgbaToPng(rgba, w, h);
  }

  const vertices = new Float32Array(totalVerts);
  const normals = new Float32Array(totalVerts);
  const indices = new Uint32Array(totalIdx);
  const faceTagIndices = new Uint32Array(Math.floor(totalIdx / 3));
  let vCursor = 0;
  let nCursor = 0;
  let iCursor = 0;
  let vertBase = 0;
  for (const m of sourceMeshes) {
    for (let i = 0; i < m.vertices.length; i++) {
      vertices[vCursor++] = m.vertices[i]!;
      normals[nCursor++] = m.normals[i] ?? 0;
    }
    for (let i = 0; i < m.indices.length; i++) {
      indices[iCursor++] = m.indices[i]! + vertBase;
    }
    vertBase += Math.floor(m.vertices.length / 3);
  }

  return renderMeshOrthographicPng(
    { vertices, normals, indices, faceTagIndices, tags: [] },
    {
      views: ["iso"],
      width: 200,
      height: 150,
      showDimensions: true,
      baseColor: "#ef4444",
    },
  ).pngBytes;
}

function lookupEntityGuid(index: IfcDocumentIndex | undefined, entityId: number): string | undefined {
  if (!index) return undefined;
  const ent = index.entitiesById.get(entityId);
  if (!ent) return undefined;
  const g = getEntityGlobalId(ent);
  return g.length > 0 ? g : undefined;
}

function combineAabbs(aabbs: readonly IfcAabb[]): IfcAabb | undefined {
  if (aabbs.length === 0) return undefined;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const box of aabbs) {
    for (let i = 0; i < 3; i++) {
      if (box.min[i]! < min[i]!) min[i] = box.min[i]!;
      if (box.max[i]! > max[i]!) max[i] = box.max[i]!;
    }
  }
  return { min, max };
}

/**
 * Exports 3D clash findings (`IfcClashReportItem[]`) and building-code
 * verification failures (`IfcVerificationWitness[]`) into a buildingSMART
 * **BCF 2.1** archive (`bcf.version`, `<guid>/markup.bcf`, `<guid>/viewpoint.bcfv`)
 * packaged as a `.bcfzip` `Uint8Array`.
 */
export function exportFindingsToBcf(
  clashes: readonly IfcClashReportItem[],
  witnesses: readonly IfcVerificationWitness[],
  options?: ExportBcfOptions,
): ExportBcfResult {
  const version: "2.1" | "3.0" = options?.version ?? "2.1";
  const compression: "deflate" | "store" = options?.compression ?? (version === "3.0" ? "deflate" : "store");
  const includeSnapshots = options?.includeSnapshots ?? version === "3.0";

  const encoder = new TextEncoder();
  const files = new Map<string, Uint8Array>();
  files.set("bcf.version", encoder.encode(buildBcfVersionXml(version)));

  const index = options?.index;
  const projectEnt = index?.entitiesByType.get("IFCPROJECT")?.[0];
  const projectGuid = projectEnt ? getEntityGlobalId(projectEnt) : undefined;
  const projectName =
    options?.projectName ??
    (projectEnt ? getEntityName(projectEnt) : undefined) ??
    index?.header.fileName ??
    "ModelScript.ifc";
  const author = options?.author ?? "modelscript@ifc.local";
  const timestamp = index?.header.timeStamp ?? "2026-12-06T00:00:00Z";

  // Build mesh lookups for witness camera target resolution
  const resolvedMeshes = options?.meshes ?? (index ? compileIfcDocument(index, { applyVoids: true }) : []);
  const meshById = new Map<number, IfcSerializedMesh>();
  const meshByGuid = new Map<string, IfcSerializedMesh>();
  for (const m of resolvedMeshes) {
    meshById.set(m.id, m);
    if (m.globalId) meshByGuid.set(m.globalId, m);
  }

  const topics: BcfTopicInput[] = [];
  let topicIdx = 0;

  for (const clash of clashes) {
    const guids: string[] = [];
    const gA = clash.elementA.globalId ?? lookupEntityGuid(index, clash.elementA.id);
    const gB = clash.elementB.globalId ?? lookupEntityGuid(index, clash.elementB.id);
    if (gA) guids.push(gA);
    if (gB && !guids.includes(gB)) guids.push(gB);

    const seed = `clash:${clash.id}:${guids.join(",")}:${topicIdx}`;
    topics.push({
      topicGuid: deterministicUuidV4(`${seed}:topic`),
      viewpointGuid: deterministicUuidV4(`${seed}:vp`),
      index: topicIdx++,
      topicType: clash.kind === "hard-clash" ? "Clash" : "Clearance",
      priority: clash.severity === "error" ? "High" : "Normal",
      title: `${clash.kind === "hard-clash" ? "Hard Clash" : "Clearance"}: ${clash.elementA.name} vs ${clash.elementB.name}`,
      description: clash.message,
      labels: [clash.kind, clash.elementA.ifcType, clash.elementB.ifcType],
      ifcGuids: guids,
      aabb: clash.overlapAabb,
      projectGuid,
      projectName,
      author,
      timestamp,
    });
  }

  const targetWitnesses = options?.includePassedWitnesses ? witnesses : witnesses.filter((w) => !w.passed);

  for (const w of targetWitnesses) {
    const guids = [...w.globalIds];
    for (const eid of w.entityIds) {
      const g = lookupEntityGuid(index, eid);
      if (g && !guids.includes(g)) guids.push(g);
    }

    const aabbs: IfcAabb[] = [];
    for (const eid of w.entityIds) {
      const m = meshById.get(eid);
      if (m) aabbs.push(m.aabb);
    }
    for (const g of guids) {
      const m = meshByGuid.get(g);
      if (m) aabbs.push(m.aabb);
    }
    const combinedAabb = combineAabbs(aabbs) ?? { min: [0, 0, 0], max: [2, 2, 2] };

    const seed = `witness:${w.ruleId}:${guids.join(",")}:${topicIdx}`;
    topics.push({
      topicGuid: deterministicUuidV4(`${seed}:topic`),
      viewpointGuid: deterministicUuidV4(`${seed}:vp`),
      index: topicIdx++,
      topicType: `CodeCompliance:${w.category}`,
      priority: w.passed ? "Low" : "High",
      title: `${w.ruleId} (${w.category})`,
      description: w.message,
      labels: [w.category, w.ruleId, w.passed ? "passed" : "violation"],
      ifcGuids: guids,
      aabb: combinedAabb,
      projectGuid,
      projectName,
      author,
      timestamp,
    });
  }

  if (version === "3.0") {
    files.set("extensions.xml", encoder.encode(buildBcf3ExtensionsXml(topics)));
  }

  for (const t of topics) {
    let topicMeshes: IfcSerializedMesh[] = [];
    if (includeSnapshots) {
      topicMeshes = t.ifcGuids.map((g) => meshByGuid.get(g)).filter((m): m is IfcSerializedMesh => m !== undefined);
      const png = renderTopicSnapshotPng(topicMeshes, resolvedMeshes);
      files.set(`${t.topicGuid}/snapshot.png`, png);
      t.hasSnapshot = true;
    }
    files.set(`${t.topicGuid}/markup.bcf`, encoder.encode(buildMarkupBcfXml(t, version)));
    files.set(`${t.topicGuid}/viewpoint.bcfv`, encoder.encode(buildViewpointBcfvXml(t, version)));
  }

  const bcfZip = buildZipArchive(files, compression);
  return {
    files,
    bcfZip,
    topicCount: topics.length,
  };
}
