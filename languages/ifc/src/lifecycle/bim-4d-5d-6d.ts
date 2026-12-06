// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — 4D Scheduling, 5D Cost Takeoff & 6D Whole-Life Carbon (LCA).
 *
 * Implements:
 * - **4D (`analyzeIfc4dSchedule`)**: Parses `IFCTASK`, `IFCTASKTIME`, `IFCWORKSCHEDULE`,
 *   `IFCRELSEQUENCE` (FS/SS/FF/SF + lag), and `IFCRELASSIGNSTOPROCESS`, computes Critical Path
 *   Method (CPM) forward/backward passes, synthesizes default phase schedules when explicit tasks
 *   are absent, and detects spatio-temporal workspace clashes across concurrent task AABBs.
 * - **5D (`computeIfc5dCostTakeoff`)**: Computes physical quantities from `Qto_*` quantity sets
 *   and mesh volume/area (`computeMeshVolumeAndArea` from `@modelscript/cad`), integrates
 *   `IFCCOSTITEM` / `IFCCOSTVALUE` when present, and aggregates costs by storey and IFC category.
 * - **6D (`computeIfc6dWholeLifeCarbon`)**: Computes A1–A5 upfront embodied carbon from
 *   `extractMaterialLayerStack` / `materialsByElementId` × material EPD factors and B6
 *   operational carbon over `lifespanYears` via `lowerIfcToThermalDae`, returning kgCO2e/m2
 *   and net-zero budget compliance.
 */

import { computeMeshVolumeAndArea, extractMaterialLayerStack } from "@modelscript/cad";
import { lowerIfcToThermalDae } from "../dae/thermal-lowerer.js";
import { extractParamList, extractParamNumber, extractParamRef, extractParamString } from "../ifc-utils.js";
import { isSubtypeOf } from "../schema.js";
import type {
  IfcDocumentIndex,
  IfcEntityRecord,
  IfcParamValue,
  IfcQuantityValue,
  IfcSerializedMesh,
  IfcSpatialNode,
} from "../types.js";

// ── 4D Scheduling Types ──────────────────────────────────────────────────────

/** Precedence relationship kind between two scheduled tasks. */
export type Ifc4dSequenceKind = "FS" | "SS" | "FF" | "SF";

/** Axis-aligned 3D workspace bounding box in meters. */
export interface Ifc4dAabb {
  min: [number, number, number];
  max: [number, number, number];
}

/** Precedence link between a predecessor task and a successor task. */
export interface Ifc4dDependency {
  predecessorId: number;
  successorId: number;
  kind: Ifc4dSequenceKind;
  lagDays: number;
  relId?: number | undefined;
}

/** CPM-scheduled task entry in the 4D schedule report. */
export interface Ifc4dTaskSchedule {
  taskId: number;
  globalId?: string | undefined;
  identification?: string | undefined;
  name: string;
  phaseCategory: string;
  workScheduleId?: number | undefined;
  workScheduleName?: string | undefined;
  durationDays: number;
  isMilestone: boolean;
  earlyStartDay: number;
  earlyFinishDay: number;
  lateStartDay: number;
  lateFinishDay: number;
  totalFloatDays: number;
  freeFloatDays: number;
  isCritical: boolean;
  assignedElementIds: number[];
  aabb?: Ifc4dAabb | undefined;
  predecessors: Ifc4dDependency[];
  successors: Ifc4dDependency[];
  scheduleStartIso?: string | undefined;
  scheduleFinishIso?: string | undefined;
}

/** Detected spatio-temporal workspace clash between two overlapping concurrent tasks. */
export interface Ifc4dTemporalClash {
  id: string;
  taskAId: number;
  taskAName: string;
  taskBId: number;
  taskBName: string;
  overlapStartDay: number;
  overlapEndDay: number;
  overlapDays: number;
  overlapAabb: Ifc4dAabb;
  overlapVolumeM3: number;
  sharedStoreyIds: number[];
  message: string;
}

/** Summary of an `IFCWORKSCHEDULE` container. */
export interface Ifc4dWorkScheduleSummary {
  id: number;
  name: string;
  startTimeIso?: string | undefined;
  finishTimeIso?: string | undefined;
  durationDays?: number | undefined;
  predefinedType?: string | undefined;
  taskIds: number[];
}

/** Complete 4D scheduling, CPM, and spatio-temporal clash analysis report. */
export interface Ifc4dScheduleReport {
  source: "explicit" | "synthetic";
  workSchedules: Ifc4dWorkScheduleSummary[];
  tasks: Ifc4dTaskSchedule[];
  dependencies: Ifc4dDependency[];
  criticalPathTaskIds: number[];
  totalDurationDays: number;
  temporalClashes: Ifc4dTemporalClash[];
  hasCycle: boolean;
}

// ── 5D Cost Takeoff Types ────────────────────────────────────────────────────

/** Source used to establish an element's physical quantity. */
export type Ifc5dQuantitySource = "qto" | "mesh" | "aabb" | "count" | "cost-item";

/** Primary quantity unit of measurement for 5D takeoff pricing. */
export type Ifc5dCostUnit = "m3" | "m2" | "m" | "ea";

/** Per-element or per-cost-item 5D quantity takeoff and cost line item. */
export interface Ifc5dCostLineItem {
  elementId: number;
  name: string;
  ifcType: string;
  storeyId?: number | undefined;
  storeyName: string;
  quantity: number;
  unit: Ifc5dCostUnit;
  unitRate: number;
  totalCost: number;
  volumeM3: number;
  surfaceAreaM2: number;
  lengthM: number;
  quantitySource: Ifc5dQuantitySource;
  costItemId?: number | undefined;
  costItemName?: string | undefined;
}

/** Cost and quantity rollup aggregated by IFC element category. */
export interface Ifc5dCategorySummary {
  ifcType: string;
  elementCount: number;
  unit: Ifc5dCostUnit;
  totalQuantity: number;
  totalVolumeM3: number;
  totalAreaM2: number;
  totalCost: number;
}

/** Cost rollup aggregated by building storey. */
export interface Ifc5dStoreySummary {
  storeyId?: number | undefined;
  storeyName: string;
  elevationM?: number | undefined;
  elementCount: number;
  totalCost: number;
}

/** Complete 5D Quantity Takeoff and Cost Report. */
export interface Ifc5dCostReport {
  currency: string;
  totalCost: number;
  totalVolumeM3: number;
  totalSurfaceAreaM2: number;
  elementCount: number;
  costItemCount: number;
  byCategory: Ifc5dCategorySummary[];
  byStorey: Ifc5dStoreySummary[];
  lineItems: Ifc5dCostLineItem[];
}

// ── 6D Whole-Life Carbon (LCA) Types ─────────────────────────────────────────

/** Options configuring whole-life carbon (A1–A5 + B6) calculations. */
export interface Ifc6dCarbonOptions {
  /** Reference building study period in years (default: 60). */
  lifespanYears?: number;
  /** Electricity/thermal grid carbon intensity in kgCO2e/kWh (default: 0.25). */
  gridCarbonKgPerKwh?: number;
  /** Annual Heating Degree Days in K·day/yr (default: 2200). */
  heatingDegreeDays?: number;
  /** Net-zero whole-life carbon target budget in kgCO2e/m2 (default: 800). */
  targetKgCo2PerM2?: number;
}

/** Embodied carbon breakdown aggregated by EPD material class. */
export interface Ifc6dMaterialBreakdown {
  material: string;
  epdCategory: string;
  volumeM3: number;
  massKg: number;
  a1ToA3KgCo2e: number;
  a4KgCo2e: number;
  a5KgCo2e: number;
  a1ToA5KgCo2e: number;
  sharePercent: number;
}

/** Per-element embodied carbon calculation record. */
export interface Ifc6dElementCarbonItem {
  elementId: number;
  name: string;
  ifcType: string;
  storeyId?: number | undefined;
  volumeM3: number;
  massKg: number;
  materials: string[];
  a1ToA3KgCo2e: number;
  a4KgCo2e: number;
  a5KgCo2e: number;
  a1ToA5KgCo2e: number;
}

/** Complete 6D Whole-Life Carbon (EN 15978 A1–A5 + B6) assessment report. */
export interface Ifc6dCarbonReport {
  floorAreaM2: number;
  lifespanYears: number;
  gridCarbonKgPerKwh: number;
  heatingDegreeDays: number;
  a1ToA3KgCo2e: number;
  a4KgCo2e: number;
  a5KgCo2e: number;
  a1ToA5KgCo2e: number;
  b6KgCo2e: number;
  totalWholeLifeKgCo2e: number;
  embodiedKgCo2PerM2: number;
  operationalKgCo2PerM2: number;
  wholeLifeKgCo2PerM2: number;
  targetKgCo2PerM2: number;
  netZeroCompliant: boolean;
  budgetMarginKgCo2PerM2: number;
  thermalSummary: {
    zoneCount: number;
    totalConductanceWPerK: number;
    annualEnergyKwh: number;
    annualCarbonKgCo2e: number;
  };
  byMaterial: Ifc6dMaterialBreakdown[];
  byElement: Ifc6dElementCarbonItem[];
}

// ── Shared Entity & Geometry Helpers ─────────────────────────────────────────

const NON_PHYSICAL_ELEMENT_TYPES = new Set<string>([
  "IFCSPACE",
  "IFCOPENINGELEMENT",
  "IFCOPENINGSTANDARDCASE",
  "IFCPROJECTIONELEMENT",
  "IFCDISTRIBUTIONPORT",
  "IFCPORT",
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCPROJECT",
]);

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function pushMapArray<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

function isPhysicalProductEntity(ent: IfcEntityRecord): boolean {
  const upper = ent.type.toUpperCase();
  if (NON_PHYSICAL_ELEMENT_TYPES.has(upper)) return false;
  return isSubtypeOf(upper, "IFCELEMENT");
}

function getEntityName(ent: IfcEntityRecord, fallbackPrefix: string): string {
  return extractParamString(ent.args[2]) ?? extractParamString(ent.args[7]) ?? `${fallbackPrefix}_${ent.id}`;
}

function collectStoreyInfoMap(index: IfcDocumentIndex): Map<number, { name: string; elevationM?: number | undefined }> {
  const map = new Map<number, { name: string; elevationM?: number | undefined }>();
  const walk = (node: IfcSpatialNode): void => {
    if (node.ifcType.toUpperCase() === "IFCBUILDINGSTOREY") {
      map.set(node.id, { name: node.name, elevationM: node.elevationM });
    }
    for (const child of node.children) walk(child);
  };
  for (const root of index.spatialTree) walk(root);
  for (const ent of index.entitiesByType.get("IFCBUILDINGSTOREY") ?? []) {
    if (!map.has(ent.id)) {
      const elev = extractParamNumber(ent.args[9]);
      map.set(ent.id, {
        name: extractParamString(ent.args[2]) ?? `Storey_${ent.id}`,
        elevationM: elev !== undefined ? elev * index.units.lengthToMeter : undefined,
      });
    }
  }
  return map;
}

function mergeAabbs(aabbs: readonly Ifc4dAabb[]): Ifc4dAabb | undefined {
  if (aabbs.length === 0) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const box of aabbs) {
    if (box.min[0] < minX) minX = box.min[0];
    if (box.min[1] < minY) minY = box.min[1];
    if (box.min[2] < minZ) minZ = box.min[2];
    if (box.max[0] > maxX) maxX = box.max[0];
    if (box.max[1] > maxY) maxY = box.max[1];
    if (box.max[2] > maxZ) maxZ = box.max[2];
  }
  if (!Number.isFinite(minX)) return undefined;
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function computeMeshMetrics(mesh: IfcSerializedMesh | undefined): {
  volumeM3: number;
  surfaceAreaM2: number;
  aabbVolumeM3: number;
  aabbAreaM2: number;
  maxFaceAreaM2: number;
  maxDimM: number;
} {
  if (!mesh) {
    return { volumeM3: 0, surfaceAreaM2: 0, aabbVolumeM3: 0, aabbAreaM2: 0, maxFaceAreaM2: 0, maxDimM: 0 };
  }
  const dx = Math.max(0, mesh.aabb.max[0] - mesh.aabb.min[0]);
  const dy = Math.max(0, mesh.aabb.max[1] - mesh.aabb.min[1]);
  const dz = Math.max(0, mesh.aabb.max[2] - mesh.aabb.min[2]);
  const aabbVolumeM3 = dx * dy * dz;
  const aabbAreaM2 = 2 * (dx * dy + dy * dz + dx * dz);
  const maxFaceAreaM2 = Math.max(dx * dy, dy * dz, dx * dz);
  const maxDimM = Math.max(dx, dy, dz);

  let volumeM3 = 0;
  let surfaceAreaM2 = 0;
  if (mesh.vertices.length >= 9 && mesh.indices.length >= 3) {
    const res = computeMeshVolumeAndArea({
      vertices: new Float32Array(mesh.vertices),
      indices: new Uint32Array(mesh.indices),
      normals: new Float32Array(mesh.normals),
      faceTagIndices: new Uint32Array(0),
      tags: [],
    });
    if (Number.isFinite(res.volume) && res.volume > 1e-9) {
      volumeM3 = res.volume;
    }
    if (Number.isFinite(res.surfaceArea) && res.surfaceArea > 1e-9) {
      surfaceAreaM2 = res.surfaceArea;
    }
  }

  return {
    volumeM3: volumeM3 > 0 ? volumeM3 : aabbVolumeM3,
    surfaceAreaM2: surfaceAreaM2 > 0 ? surfaceAreaM2 : aabbAreaM2,
    aabbVolumeM3,
    aabbAreaM2,
    maxFaceAreaM2,
    maxDimM,
  };
}

interface ExtractedElementQuantities {
  volumeM3?: number;
  areaM2?: number;
  lengthM?: number;
  count?: number;
}

function extractQtoQuantities(
  index: IfcDocumentIndex,
  elementId: number,
  extraQuantities?: readonly IfcQuantityValue[],
): ExtractedElementQuantities {
  const out: ExtractedElementQuantities = {};
  const lenScale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
  const areaScale = index.units.areaToSqMeter > 0 ? index.units.areaToSqMeter : 1;
  const volScale = index.units.volumeToCubicMeter > 0 ? index.units.volumeToCubicMeter : 1;

  const allQuantities: IfcQuantityValue[] = [];
  for (const qset of index.quantitiesByElementId.get(elementId) ?? []) {
    for (const q of Object.values(qset.quantities)) {
      allQuantities.push(q);
    }
  }
  if (extraQuantities) {
    for (const q of extraQuantities) allQuantities.push(q);
  }

  for (const q of allQuantities) {
    if (!Number.isFinite(q.value) || q.value <= 0) continue;
    const lower = q.name.toLowerCase();
    if (q.kind === "volume") {
      if (out.volumeM3 === undefined || lower.includes("netvolume") || lower.includes("grossvolume")) {
        out.volumeM3 = q.value * volScale;
      }
    } else if (q.kind === "area") {
      if (
        out.areaM2 === undefined ||
        lower.includes("netarea") ||
        lower.includes("netsidearea") ||
        lower.includes("grossarea") ||
        lower === "area"
      ) {
        out.areaM2 = q.value * areaScale;
      }
    } else if (q.kind === "length") {
      if (out.lengthM === undefined || lower === "length" || lower.includes("netlength")) {
        out.lengthM = q.value * lenScale;
      }
    } else if (q.kind === "count") {
      if (out.count === undefined) {
        out.count = q.value;
      }
    }
  }
  return out;
}

// ── 4D ISO-8601 Duration & DateTime Linear Parsers ───────────────────────────

/**
 * Parses an ISO 8601 duration string (e.g. `'P5D'`, `'P1W2D'`, `'PT16H'`, `'-P2D'`)
 * into days in a single linear scan without regex backtracking.
 */
function parseIsoDurationDays(raw: string | number | undefined, hoursPerDay = 8): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : undefined;
  }
  const s = raw.trim();
  if (s.length === 0) return undefined;

  const directNum = Number(s);
  if (Number.isFinite(directNum)) return directNum;

  let i = 0;
  let sign = 1;
  if (s.charCodeAt(i) === 45 /* - */) {
    sign = -1;
    i++;
  } else if (s.charCodeAt(i) === 43 /* + */) {
    i++;
  }
  if (i >= s.length || (s.charCodeAt(i) !== 80 /* P */ && s.charCodeAt(i) !== 112) /* p */) {
    return undefined;
  }
  i++;

  let inTime = false;
  let totalDays = 0;
  let parsedAny = false;

  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (ch === 84 /* T */ || ch === 116 /* t */) {
      inTime = true;
      i++;
      continue;
    }
    const numStart = i;
    let hasDigit = false;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if ((c >= 48 && c <= 57) || c === 46 || c === 44) {
        if (c >= 48 && c <= 57) hasDigit = true;
        i++;
      } else {
        break;
      }
    }
    if (!hasDigit || i >= s.length) return undefined;
    const val = Number(s.slice(numStart, i).replace(",", "."));
    if (!Number.isFinite(val)) return undefined;

    const unit = s.charAt(i).toUpperCase();
    i++;
    parsedAny = true;

    if (!inTime) {
      if (unit === "Y") totalDays += val * 365;
      else if (unit === "M") totalDays += val * 30;
      else if (unit === "W") totalDays += val * 7;
      else if (unit === "D") totalDays += val;
      else return undefined;
    } else {
      if (unit === "H") totalDays += val / hoursPerDay;
      else if (unit === "M") totalDays += val / (hoursPerDay * 60);
      else if (unit === "S") totalDays += val / (hoursPerDay * 3600);
      else return undefined;
    }
  }

  return parsedAny ? sign * totalDays : undefined;
}

function parseIsoDateMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

function parseDurationFromParam(val: IfcParamValue | undefined, hoursPerDay = 8): number | undefined {
  const num = extractParamNumber(val);
  if (num !== undefined) return num;
  const str = extractParamString(val);
  if (str !== undefined) return parseIsoDurationDays(str, hoursPerDay);
  return undefined;
}

function parseIfcBooleanParam(val: IfcParamValue | undefined): boolean | undefined {
  const s = extractParamString(val);
  if (!s) return undefined;
  const u = s.toUpperCase();
  if (u === "T" || u === "TRUE") return true;
  if (u === "F" || u === "FALSE") return false;
  return undefined;
}

function normalizeSequenceKind(raw: string | undefined): Ifc4dSequenceKind {
  const u = (raw ?? "").toUpperCase();
  if (u === "START_START" || u === "SS") return "SS";
  if (u === "FINISH_FINISH" || u === "FF") return "FF";
  if (u === "START_FINISH" || u === "SF") return "SF";
  return "FS";
}

function classifyElementPhase(ifcType: string): {
  phaseIndex: number;
  phaseCategory: string;
  baseDaysPerElement: number;
} {
  const u = ifcType.toUpperCase();
  if (u.includes("FOOTING") || u.includes("PILE") || u.includes("SLAB") || u.includes("PLATE")) {
    return { phaseIndex: 0, phaseCategory: "Substructure & Slabs", baseDaysPerElement: 4 };
  }
  if (
    u.includes("COLUMN") ||
    u.includes("BEAM") ||
    u.includes("WALL") ||
    u.includes("MEMBER") ||
    u.includes("STAIR") ||
    u.includes("RAMP")
  ) {
    return { phaseIndex: 1, phaseCategory: "Structural Frame & Walls", baseDaysPerElement: 3 };
  }
  if (
    u.includes("ROOF") ||
    u.includes("WINDOW") ||
    u.includes("DOOR") ||
    u.includes("CURTAINWALL") ||
    u.includes("COVERING") ||
    u.includes("RAILING")
  ) {
    return { phaseIndex: 2, phaseCategory: "Envelope & Openings", baseDaysPerElement: 2 };
  }
  return { phaseIndex: 3, phaseCategory: "MEP Systems & Fit-Out", baseDaysPerElement: 2 };
}

// ── 4D CPM Engine & Spatio-Temporal Clash Detection ──────────────────────────

interface InternalTaskNode {
  taskId: number;
  globalId?: string | undefined;
  identification?: string | undefined;
  name: string;
  phaseCategory: string;
  workScheduleId?: number | undefined;
  workScheduleName?: string | undefined;
  durationDays: number;
  isMilestone: boolean;
  assignedElementIds: number[];
  aabb?: Ifc4dAabb | undefined;
  minStartOffsetDay: number;
  scheduleStartIso?: string | undefined;
  scheduleFinishIso?: string | undefined;
}

function runCpmAndAssembleReport(
  source: "explicit" | "synthetic",
  workSchedules: Ifc4dWorkScheduleSummary[],
  nodes: InternalTaskNode[],
  rawDeps: Ifc4dDependency[],
  index: IfcDocumentIndex,
): Ifc4dScheduleReport {
  const nodeById = new Map<number, InternalTaskNode>();
  for (const n of nodes) nodeById.set(n.taskId, n);

  const validDeps = rawDeps.filter(
    (d) => d.predecessorId !== d.successorId && nodeById.has(d.predecessorId) && nodeById.has(d.successorId),
  );

  const outEdges = new Map<number, Ifc4dDependency[]>();
  const inEdges = new Map<number, Ifc4dDependency[]>();
  const inDegree = new Map<number, number>();
  for (const n of nodes) {
    outEdges.set(n.taskId, []);
    inEdges.set(n.taskId, []);
    inDegree.set(n.taskId, 0);
  }
  for (const d of validDeps) {
    outEdges.get(d.predecessorId)!.push(d);
    inEdges.get(d.successorId)!.push(d);
    inDegree.set(d.successorId, (inDegree.get(d.successorId) ?? 0) + 1);
  }

  // Kahn topological sort
  const queue: number[] = [];
  for (const n of nodes) {
    if ((inDegree.get(n.taskId) ?? 0) === 0) queue.push(n.taskId);
  }
  const topoOrder: number[] = [];
  const remainingDeg = new Map(inDegree);
  while (queue.length > 0) {
    const id = queue.shift()!;
    topoOrder.push(id);
    for (const edge of outEdges.get(id) ?? []) {
      const nextDeg = (remainingDeg.get(edge.successorId) ?? 1) - 1;
      remainingDeg.set(edge.successorId, nextDeg);
      if (nextDeg === 0) queue.push(edge.successorId);
    }
  }

  const hasCycle = topoOrder.length < nodes.length;
  if (hasCycle) {
    const inTopo = new Set(topoOrder);
    for (const n of nodes) {
      if (!inTopo.has(n.taskId)) topoOrder.push(n.taskId);
    }
  }

  // Forward pass
  const earlyStart = new Map<number, number>();
  const earlyFinish = new Map<number, number>();
  for (const id of topoOrder) {
    const n = nodeById.get(id)!;
    let es = Math.max(0, n.minStartOffsetDay);
    for (const dep of inEdges.get(id) ?? []) {
      const predEs = earlyStart.get(dep.predecessorId);
      const predEf = earlyFinish.get(dep.predecessorId);
      if (predEs === undefined || predEf === undefined) continue;
      let candidate = 0;
      if (dep.kind === "FS") candidate = predEf + dep.lagDays;
      else if (dep.kind === "SS") candidate = predEs + dep.lagDays;
      else if (dep.kind === "FF") candidate = predEf + dep.lagDays - n.durationDays;
      else candidate = predEs + dep.lagDays - n.durationDays; // SF
      if (candidate > es) es = candidate;
    }
    es = Math.max(0, es);
    earlyStart.set(id, es);
    earlyFinish.set(id, es + n.durationDays);
  }

  let totalDurationDays = 0;
  for (const ef of earlyFinish.values()) {
    if (ef > totalDurationDays) totalDurationDays = ef;
  }

  // Backward pass
  const lateStart = new Map<number, number>();
  const lateFinish = new Map<number, number>();
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const id = topoOrder[i]!;
    const n = nodeById.get(id)!;
    let lf = totalDurationDays;
    for (const dep of outEdges.get(id) ?? []) {
      const succLs = lateStart.get(dep.successorId);
      const succLf = lateFinish.get(dep.successorId);
      if (succLs === undefined || succLf === undefined) continue;
      let candidate = totalDurationDays;
      if (dep.kind === "FS") candidate = succLs - dep.lagDays;
      else if (dep.kind === "SS") candidate = succLs - dep.lagDays + n.durationDays;
      else if (dep.kind === "FF") candidate = succLf - dep.lagDays;
      else candidate = succLf - dep.lagDays + n.durationDays; // SF
      if (candidate < lf) lf = candidate;
    }
    lateFinish.set(id, lf);
    lateStart.set(id, lf - n.durationDays);
  }

  // Assemble scheduled tasks
  const tasks: Ifc4dTaskSchedule[] = [];
  const criticalPathTaskIds: number[] = [];

  for (const id of topoOrder) {
    const n = nodeById.get(id)!;
    const es = earlyStart.get(id) ?? 0;
    const ef = earlyFinish.get(id) ?? n.durationDays;
    const ls = lateStart.get(id) ?? es;
    const lf = lateFinish.get(id) ?? ef;
    const totalFloat = ls - es;
    const isCritical = Math.abs(totalFloat) <= 1e-5;

    const succs = outEdges.get(id) ?? [];
    let freeFloat = totalDurationDays - ef;
    if (succs.length > 0) {
      freeFloat = Infinity;
      for (const dep of succs) {
        const sEs = earlyStart.get(dep.successorId) ?? 0;
        const sEf = earlyFinish.get(dep.successorId) ?? 0;
        let ff = 0;
        if (dep.kind === "FS") ff = sEs - ef - dep.lagDays;
        else if (dep.kind === "SS") ff = sEs - es - dep.lagDays;
        else if (dep.kind === "FF") ff = sEf - ef - dep.lagDays;
        else ff = sEf - es - dep.lagDays;
        if (ff < freeFloat) freeFloat = ff;
      }
      if (!Number.isFinite(freeFloat)) freeFloat = 0;
    }

    if (isCritical) criticalPathTaskIds.push(id);

    tasks.push({
      taskId: n.taskId,
      globalId: n.globalId,
      identification: n.identification,
      name: n.name,
      phaseCategory: n.phaseCategory,
      workScheduleId: n.workScheduleId,
      workScheduleName: n.workScheduleName,
      durationDays: round4(n.durationDays),
      isMilestone: n.isMilestone,
      earlyStartDay: round4(es),
      earlyFinishDay: round4(ef),
      lateStartDay: round4(ls),
      lateFinishDay: round4(lf),
      totalFloatDays: round4(Math.abs(totalFloat) <= 1e-6 ? 0 : totalFloat),
      freeFloatDays: round4(Math.max(0, freeFloat)),
      isCritical,
      assignedElementIds: n.assignedElementIds,
      aabb: n.aabb,
      predecessors: inEdges.get(id) ?? [],
      successors: succs,
      scheduleStartIso: n.scheduleStartIso,
      scheduleFinishIso: n.scheduleFinishIso,
    });
  }

  // Spatio-temporal workspace clash detection between concurrent task AABBs
  const temporalClashes: Ifc4dTemporalClash[] = [];
  const TIME_EPS = 1e-6;
  const SPACE_EPS = 1e-4;

  for (let i = 0; i < tasks.length; i++) {
    const a = tasks[i]!;
    if (!a.aabb || a.durationDays <= TIME_EPS) continue;
    for (let j = i + 1; j < tasks.length; j++) {
      const b = tasks[j]!;
      if (!b.aabb || b.durationDays <= TIME_EPS) continue;

      const overlapStart = Math.max(a.earlyStartDay, b.earlyStartDay);
      const overlapEnd = Math.min(a.earlyFinishDay, b.earlyFinishDay);
      const overlapDays = overlapEnd - overlapStart;
      if (overlapDays <= TIME_EPS) continue;

      const minX = Math.max(a.aabb.min[0], b.aabb.min[0]);
      const minY = Math.max(a.aabb.min[1], b.aabb.min[1]);
      const minZ = Math.max(a.aabb.min[2], b.aabb.min[2]);
      const maxX = Math.min(a.aabb.max[0], b.aabb.max[0]);
      const maxY = Math.min(a.aabb.max[1], b.aabb.max[1]);
      const maxZ = Math.min(a.aabb.max[2], b.aabb.max[2]);

      const dx = maxX - minX;
      const dy = maxY - minY;
      const dz = maxZ - minZ;
      if (dx <= SPACE_EPS || dy <= SPACE_EPS || dz <= SPACE_EPS) continue;

      const storeysA = new Set<number>();
      for (const eid of a.assignedElementIds) {
        const s = index.containedInStoreyByElementId.get(eid);
        if (s !== undefined) storeysA.add(s);
      }
      const sharedStoreyIds: number[] = [];
      for (const eid of b.assignedElementIds) {
        const s = index.containedInStoreyByElementId.get(eid);
        if (s !== undefined && storeysA.has(s) && !sharedStoreyIds.includes(s)) {
          sharedStoreyIds.push(s);
        }
      }

      const overlapVolumeM3 = round4(dx * dy * dz);
      const oStart = round4(overlapStart);
      const oEnd = round4(overlapEnd);
      const oDays = round4(overlapDays);
      temporalClashes.push({
        id: `4D-CLASH-${a.taskId}-${b.taskId}`,
        taskAId: a.taskId,
        taskAName: a.name,
        taskBId: b.taskId,
        taskBName: b.name,
        overlapStartDay: oStart,
        overlapEndDay: oEnd,
        overlapDays: oDays,
        overlapAabb: {
          min: [round4(minX), round4(minY), round4(minZ)],
          max: [round4(maxX), round4(maxY), round4(maxZ)],
        },
        overlapVolumeM3,
        sharedStoreyIds,
        message:
          `Spatio-temporal workspace clash between '${a.name}' (#${a.taskId}) and ` +
          `'${b.name}' (#${b.taskId}): concurrent for ${oDays} day(s) ` +
          `[${oStart}..${oEnd}] with ${overlapVolumeM3} m3 AABB overlap.`,
      });
    }
  }

  return {
    source,
    workSchedules,
    tasks,
    dependencies: validDeps,
    criticalPathTaskIds,
    totalDurationDays: round4(totalDurationDays),
    temporalClashes,
    hasCycle,
  };
}

/**
 * Performs 4D construction schedule analysis on an indexed IFC model and compiled meshes.
 *
 * Parses explicit `IFCTASK`, `IFCTASKTIME`, `IFCWORKSCHEDULE`, `IFCRELSEQUENCE` (FS/SS/FF/SF + lag),
 * and `IFCRELASSIGNSTOPROCESS` entities, runs Critical Path Method (CPM) forward/backward passes,
 * synthesizes a realistic storey/category phase schedule when no explicit `IFCTASK`s exist, and
 * detects spatio-temporal workspace clashes across overlapping concurrent task AABBs.
 */
export function analyzeIfc4dSchedule(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
): Ifc4dScheduleReport {
  const meshById = new Map<number, IfcSerializedMesh>();
  for (const m of meshes) meshById.set(m.id, m);

  const explicitTasks = index.entitiesByType.get("IFCTASK") ?? [];

  if (explicitTasks.length > 0) {
    // 1. Work schedules and control assignments
    const workScheduleMap = new Map<number, Ifc4dWorkScheduleSummary>();
    for (const ws of index.entitiesByType.get("IFCWORKSCHEDULE") ?? []) {
      workScheduleMap.set(ws.id, {
        id: ws.id,
        name: extractParamString(ws.args[2]) ?? `WorkSchedule_${ws.id}`,
        startTimeIso: extractParamString(ws.args[11]),
        finishTimeIso: extractParamString(ws.args[12]),
        durationDays: parseDurationFromParam(ws.args[9]),
        predefinedType: extractParamString(ws.args[13]),
        taskIds: [],
      });
    }

    const taskToScheduleId = new Map<number, number>();
    for (const rel of index.entitiesByType.get("IFCRELASSIGNSTOCONTROL") ?? []) {
      const controlId = extractParamRef(rel.args[6]);
      if (controlId === undefined || !workScheduleMap.has(controlId)) continue;
      for (const item of extractParamList(rel.args[4])) {
        const objId = extractParamRef(item);
        if (objId !== undefined && !taskToScheduleId.has(objId)) {
          taskToScheduleId.set(objId, controlId);
          workScheduleMap.get(controlId)!.taskIds.push(objId);
        }
      }
    }
    for (const rel of index.entitiesByType.get("IFCRELNESTS") ?? []) {
      const parentId = extractParamRef(rel.args[4]);
      if (parentId === undefined || !workScheduleMap.has(parentId)) continue;
      for (const item of extractParamList(rel.args[5])) {
        const objId = extractParamRef(item);
        if (objId !== undefined && !taskToScheduleId.has(objId)) {
          taskToScheduleId.set(objId, parentId);
          workScheduleMap.get(parentId)!.taskIds.push(objId);
        }
      }
    }

    // 2. Element-to-task assignments via IFCRELASSIGNSTOPROCESS
    const elementsByTaskId = new Map<number, number[]>();
    for (const rel of index.entitiesByType.get("IFCRELASSIGNSTOPROCESS") ?? []) {
      const taskId = extractParamRef(rel.args[6]);
      if (taskId === undefined) continue;
      for (const item of extractParamList(rel.args[4])) {
        const objId = extractParamRef(item);
        if (objId !== undefined) {
          pushMapArray(elementsByTaskId, taskId, objId);
        }
      }
    }

    // 3. Parse IFCTASK + IFCTASKTIME metadata
    interface RawTaskMeta {
      ent: IfcEntityRecord;
      durationDays: number;
      isMilestone: boolean;
      startMs?: number | undefined;
      finishMs?: number | undefined;
      scheduleStartIso?: string | undefined;
      scheduleFinishIso?: string | undefined;
    }

    const taskMetas: RawTaskMeta[] = [];
    let earliestDateMs = Infinity;

    for (const ws of workScheduleMap.values()) {
      const wsMs = parseIsoDateMs(ws.startTimeIso);
      if (wsMs !== undefined && wsMs < earliestDateMs) earliestDateMs = wsMs;
    }

    for (const taskEnt of explicitTasks) {
      let taskTimeId = extractParamRef(taskEnt.args[11]);
      if (taskTimeId === undefined) {
        for (const arg of taskEnt.args) {
          const refId = extractParamRef(arg);
          if (refId !== undefined && index.entitiesById.get(refId)?.type === "IFCTASKTIME") {
            taskTimeId = refId;
            break;
          }
        }
      }
      const taskTimeEnt = taskTimeId !== undefined ? index.entitiesById.get(taskTimeId) : undefined;
      const isMilestone = parseIfcBooleanParam(taskEnt.args[9]) ?? false;

      let durationDays: number | undefined;
      let scheduleStartIso: string | undefined;
      let scheduleFinishIso: string | undefined;
      let startMs: number | undefined;
      let finishMs: number | undefined;

      if (taskTimeEnt) {
        const durType = (extractParamString(taskTimeEnt.args[3]) ?? "").toUpperCase();
        const hoursPerDay = durType === "ELAPSEDTIME" ? 24 : 8;
        scheduleStartIso = extractParamString(taskTimeEnt.args[5]) ?? extractParamString(taskTimeEnt.args[7]);
        scheduleFinishIso = extractParamString(taskTimeEnt.args[6]) ?? extractParamString(taskTimeEnt.args[8]);
        startMs = parseIsoDateMs(scheduleStartIso);
        finishMs = parseIsoDateMs(scheduleFinishIso);
        if (startMs !== undefined && startMs < earliestDateMs) earliestDateMs = startMs;

        durationDays =
          parseDurationFromParam(taskTimeEnt.args[4], hoursPerDay) ??
          parseDurationFromParam(taskTimeEnt.args[15], hoursPerDay) ??
          parseDurationFromParam(taskTimeEnt.args[18], hoursPerDay);

        if (durationDays === undefined && startMs !== undefined && finishMs !== undefined && finishMs >= startMs) {
          durationDays = (finishMs - startMs) / 86_400_000;
        }
      }

      if (durationDays === undefined) {
        durationDays = isMilestone ? 0 : 1;
      }

      taskMetas.push({
        ent: taskEnt,
        durationDays: Math.max(0, durationDays),
        isMilestone,
        startMs,
        finishMs,
        scheduleStartIso,
        scheduleFinishIso,
      });
    }

    const nodes: InternalTaskNode[] = [];
    for (const meta of taskMetas) {
      const taskEnt = meta.ent;
      const wsId = taskToScheduleId.get(taskEnt.id);
      const wsSummary = wsId !== undefined ? workScheduleMap.get(wsId) : undefined;
      const assignedIds = Array.from(new Set(elementsByTaskId.get(taskEnt.id) ?? []));
      const aabbs: Ifc4dAabb[] = [];
      for (const eid of assignedIds) {
        const mesh = meshById.get(eid);
        if (mesh) aabbs.push(mesh.aabb);
      }

      const minStartOffsetDay =
        meta.startMs !== undefined && Number.isFinite(earliestDateMs)
          ? Math.max(0, (meta.startMs - earliestDateMs) / 86_400_000)
          : 0;

      nodes.push({
        taskId: taskEnt.id,
        globalId: extractParamString(taskEnt.args[0]),
        identification: extractParamString(taskEnt.args[5]),
        name: extractParamString(taskEnt.args[2]) ?? `Task_${taskEnt.id}`,
        phaseCategory:
          extractParamString(taskEnt.args[12]) ??
          extractParamString(taskEnt.args[8]) ??
          extractParamString(taskEnt.args[4]) ??
          "ExplicitTask",
        workScheduleId: wsId,
        workScheduleName: wsSummary?.name,
        durationDays: meta.durationDays,
        isMilestone: meta.isMilestone,
        assignedElementIds: assignedIds,
        aabb: mergeAabbs(aabbs),
        minStartOffsetDay,
        scheduleStartIso: meta.scheduleStartIso,
        scheduleFinishIso: meta.scheduleFinishIso,
      });
    }

    // 4. Parse IFCRELSEQUENCE dependencies (FS / SS / FF / SF + lag)
    const durationById = new Map<number, number>();
    for (const n of nodes) durationById.set(n.taskId, n.durationDays);

    const deps: Ifc4dDependency[] = [];
    for (const rel of index.entitiesByType.get("IFCRELSEQUENCE") ?? []) {
      const predId = extractParamRef(rel.args[4]);
      const succId = extractParamRef(rel.args[5]);
      if (predId === undefined || succId === undefined) continue;

      const kind = normalizeSequenceKind(extractParamString(rel.args[7]));
      let lagDays = 0;

      const lagRef = extractParamRef(rel.args[6]);
      if (lagRef !== undefined) {
        const lagEnt = index.entitiesById.get(lagRef);
        if (lagEnt) {
          const lagValParam = lagEnt.args[3];
          const durType = (extractParamString(lagEnt.args[4]) ?? "").toUpperCase();
          const hoursPerDay = durType === "ELAPSEDTIME" ? 24 : 8;
          if (lagValParam?.kind === "typed" && lagValParam.type.toUpperCase().includes("RATIOMEASURE")) {
            const ratio = extractParamNumber(lagValParam);
            if (ratio !== undefined) {
              lagDays = ratio * (durationById.get(predId) ?? 0);
            }
          } else {
            lagDays = parseDurationFromParam(lagValParam, hoursPerDay) ?? 0;
          }
        }
      } else {
        lagDays = parseDurationFromParam(rel.args[6]) ?? 0;
      }

      deps.push({
        predecessorId: predId,
        successorId: succId,
        kind,
        lagDays,
        relId: rel.id,
      });
    }

    return runCpmAndAssembleReport("explicit", Array.from(workScheduleMap.values()), nodes, deps, index);
  }

  // ── Synthetic Fallback Phase Schedule (when no explicit IFCTASK exists) ──────
  const storeyInfoMap = collectStoreyInfoMap(index);
  const physicalElementIds: number[] = [];
  const seenElemIds = new Set<number>();

  for (const m of meshes) {
    const ent = index.entitiesById.get(m.id);
    if (ent && !isPhysicalProductEntity(ent)) continue;
    if (!seenElemIds.has(m.id)) {
      seenElemIds.add(m.id);
      physicalElementIds.push(m.id);
    }
  }
  for (const ent of index.entities) {
    if (!seenElemIds.has(ent.id) && isPhysicalProductEntity(ent)) {
      seenElemIds.add(ent.id);
      physicalElementIds.push(ent.id);
    }
  }

  // Group elements by storey (ordered by elevation ascending, unassigned last)
  const storeyIds = new Set<number | undefined>();
  for (const eid of physicalElementIds) {
    storeyIds.add(index.containedInStoreyByElementId.get(eid) ?? meshById.get(eid)?.storeyId);
  }

  const orderedStoreys = Array.from(storeyIds).sort((a, b) => {
    if (a === undefined && b === undefined) return 0;
    if (a === undefined) return 1;
    if (b === undefined) return -1;
    const ea = storeyInfoMap.get(a)?.elevationM ?? 0;
    const eb = storeyInfoMap.get(b)?.elevationM ?? 0;
    return ea - eb || a - b;
  });

  const syntheticNodes: InternalTaskNode[] = [];
  const syntheticDeps: Ifc4dDependency[] = [];
  let nextSyntheticTaskId = -1;
  let prevStoreyStructureTaskId: number | undefined;
  let prevStoreyLastTaskId: number | undefined;

  for (const storeyId of orderedStoreys) {
    const storeyName =
      storeyId !== undefined ? (storeyInfoMap.get(storeyId)?.name ?? `Storey_${storeyId}`) : "Site / Unassigned";
    const storeyElems = physicalElementIds.filter(
      (eid) => (index.containedInStoreyByElementId.get(eid) ?? meshById.get(eid)?.storeyId) === storeyId,
    );
    if (storeyElems.length === 0) continue;

    // Bucket into canonical phases 0..3
    const phaseBuckets = new Map<number, { category: string; elementIds: number[]; baseDays: number }>();
    for (const eid of storeyElems) {
      const ent = index.entitiesById.get(eid);
      const ifcType = ent?.type ?? meshById.get(eid)?.ifcType ?? "IFCBUILDINGELEMENTPROXY";
      const cls = classifyElementPhase(ifcType);
      let bucket = phaseBuckets.get(cls.phaseIndex);
      if (!bucket) {
        bucket = { category: cls.phaseCategory, elementIds: [], baseDays: 0 };
        phaseBuckets.set(cls.phaseIndex, bucket);
      }
      bucket.elementIds.push(eid);
      bucket.baseDays += cls.baseDaysPerElement;
    }

    const sortedPhases = Array.from(phaseBuckets.entries()).sort((a, b) => a[0] - b[0]);
    const phaseTaskIdMap = new Map<number, number>();

    for (const [phaseIdx, bucket] of sortedPhases) {
      const taskId = nextSyntheticTaskId--;
      const aabbs: Ifc4dAabb[] = [];
      for (const eid of bucket.elementIds) {
        const mesh = meshById.get(eid);
        if (mesh) aabbs.push(mesh.aabb);
      }
      const durationDays = Math.max(2, Math.min(30, bucket.baseDays));
      syntheticNodes.push({
        taskId,
        identification: `SYN-${storeyId ?? "SITE"}-P${phaseIdx + 1}`,
        name: `${storeyName} — ${bucket.category}`,
        phaseCategory: bucket.category,
        durationDays,
        isMilestone: false,
        assignedElementIds: bucket.elementIds,
        aabb: mergeAabbs(aabbs),
        minStartOffsetDay: 0,
      });
      phaseTaskIdMap.set(phaseIdx, taskId);
    }

    // Chain phases within the storey:
    // 0 (Substructure/Slabs) -> 1 (Structure/Walls) -> 2 (Envelope/Openings)
    //                                               \-> 3 (MEP Rough-In)
    const t0 = phaseTaskIdMap.get(0);
    const t1 = phaseTaskIdMap.get(1);
    const t2 = phaseTaskIdMap.get(2);
    const t3 = phaseTaskIdMap.get(3);

    const anchorTask = t0 ?? t1 ?? t2 ?? t3;
    if (anchorTask !== undefined) {
      const predStoreyAnchor = prevStoreyStructureTaskId ?? prevStoreyLastTaskId;
      if (predStoreyAnchor !== undefined) {
        syntheticDeps.push({
          predecessorId: predStoreyAnchor,
          successorId: anchorTask,
          kind: "FS",
          lagDays: 0,
        });
      }
    }

    if (t0 !== undefined && t1 !== undefined) {
      syntheticDeps.push({ predecessorId: t0, successorId: t1, kind: "FS", lagDays: 0 });
    }
    const structDriver = t1 ?? t0;
    if (structDriver !== undefined && t2 !== undefined) {
      syntheticDeps.push({ predecessorId: structDriver, successorId: t2, kind: "FS", lagDays: 0 });
    }
    if (structDriver !== undefined && t3 !== undefined) {
      syntheticDeps.push({ predecessorId: structDriver, successorId: t3, kind: "FS", lagDays: 0 });
    }

    prevStoreyStructureTaskId = t1 ?? t0 ?? prevStoreyStructureTaskId;
    prevStoreyLastTaskId = t2 ?? t3 ?? t1 ?? t0 ?? prevStoreyLastTaskId;
  }

  return runCpmAndAssembleReport(
    "synthetic",
    [
      {
        id: -1000,
        name: "Synthesized Construction Master Schedule",
        predefinedType: "SYNTHETIC",
        taskIds: syntheticNodes.map((n) => n.taskId),
      },
    ],
    syntheticNodes,
    syntheticDeps,
    index,
  );
}

// ── 5D Cost Takeoff Engine ───────────────────────────────────────────────────

interface CostCatalogEntry {
  unit: Ifc5dCostUnit;
  rate: number;
}

const DEFAULT_COST_CATALOG: Record<string, CostCatalogEntry> = {
  IFCWALL: { unit: "m3", rate: 280 },
  IFCWALLSTANDARDCASE: { unit: "m3", rate: 280 },
  IFCWALLELEMENTEDCASE: { unit: "m3", rate: 280 },
  IFCSLAB: { unit: "m3", rate: 240 },
  IFCSLABSTANDARDCASE: { unit: "m3", rate: 240 },
  IFCSLABELEMENTEDCASE: { unit: "m3", rate: 240 },
  IFCBEAM: { unit: "m3", rate: 360 },
  IFCBEAMSTANDARDCASE: { unit: "m3", rate: 360 },
  IFCCOLUMN: { unit: "m3", rate: 380 },
  IFCCOLUMNSTANDARDCASE: { unit: "m3", rate: 380 },
  IFCFOOTING: { unit: "m3", rate: 220 },
  IFCPILE: { unit: "m3", rate: 260 },
  IFCMEMBER: { unit: "m3", rate: 350 },
  IFCSTAIR: { unit: "m3", rate: 320 },
  IFCSTAIRFLIGHT: { unit: "m3", rate: 320 },
  IFCRAMP: { unit: "m3", rate: 300 },
  IFCWINDOW: { unit: "m2", rate: 420 },
  IFCWINDOWSTANDARDCASE: { unit: "m2", rate: 420 },
  IFCDOOR: { unit: "m2", rate: 350 },
  IFCDOORSTANDARDCASE: { unit: "m2", rate: 350 },
  IFCCURTAINWALL: { unit: "m2", rate: 520 },
  IFCROOF: { unit: "m2", rate: 190 },
  IFCCOVERING: { unit: "m2", rate: 85 },
  IFCPLATE: { unit: "m2", rate: 160 },
  IFCDUCTSEGMENT: { unit: "m", rate: 95 },
  IFCPIPESEGMENT: { unit: "m", rate: 75 },
  IFCCABLESEGMENT: { unit: "m", rate: 45 },
  IFCCABLECARRIERSEGMENT: { unit: "m", rate: 65 },
  IFCRAILING: { unit: "m", rate: 140 },
  IFCDUCTFITTING: { unit: "ea", rate: 220 },
  IFCPIPEFITTING: { unit: "ea", rate: 160 },
  IFCFLOWFITTING: { unit: "ea", rate: 180 },
  IFCFLOWTERMINAL: { unit: "ea", rate: 320 },
  IFCAIRTERMINAL: { unit: "ea", rate: 280 },
  IFCSANITARYTERMINAL: { unit: "ea", rate: 480 },
  IFCLIGHTFIXTURE: { unit: "ea", rate: 240 },
  IFCEQUIPMENTELEMENT: { unit: "ea", rate: 1500 },
  IFCFURNISHINGELEMENT: { unit: "ea", rate: 450 },
  IFCFURNITURE: { unit: "ea", rate: 450 },
};

interface ParsedCostValue {
  amount: number;
  unitKind?: Ifc5dCostUnit | undefined;
  category?: string | undefined;
}

function evaluateCostValueEntity(
  costValId: number,
  index: IfcDocumentIndex,
  visited = new Set<number>(),
): ParsedCostValue | undefined {
  if (visited.has(costValId)) return undefined;
  visited.add(costValId);
  const ent = index.entitiesById.get(costValId);
  if (!ent) return undefined;

  let amount = extractParamNumber(ent.args[2]);
  const unitBasisRef = extractParamRef(ent.args[3]);
  let unitKind: Ifc5dCostUnit | undefined;
  let basisFactor = 1;

  if (unitBasisRef !== undefined) {
    const mw = index.entitiesById.get(unitBasisRef);
    if (mw && mw.type === "IFCMEASUREWITHUNIT") {
      const mVal = extractParamNumber(mw.args[0]);
      if (mVal !== undefined && mVal > 0) basisFactor = mVal;
      const unitRef = extractParamRef(mw.args[1]);
      const unitEnt = unitRef !== undefined ? index.entitiesById.get(unitRef) : undefined;
      const uType = (unitEnt ? extractParamString(unitEnt.args[1]) : undefined)?.toUpperCase();
      if (uType === "VOLUMEUNIT") unitKind = "m3";
      else if (uType === "AREAUNIT") unitKind = "m2";
      else if (uType === "LENGTHUNIT") unitKind = "m";
    }
  }

  const componentRefs = extractParamList(ent.args[9]);
  if (amount === undefined && componentRefs.length > 0) {
    const op = (extractParamString(ent.args[8]) ?? "ADD").toUpperCase();
    let acc = op === "MULTIPLY" ? 1 : 0;
    let count = 0;
    for (const item of componentRefs) {
      const cid = extractParamRef(item);
      if (cid === undefined) continue;
      const sub = evaluateCostValueEntity(cid, index, visited);
      if (!sub) continue;
      if (count === 0) {
        acc = sub.amount;
      } else if (op === "MULTIPLY") {
        acc *= sub.amount;
      } else if (op === "SUBTRACT") {
        acc -= sub.amount;
      } else {
        acc += sub.amount;
      }
      if (!unitKind && sub.unitKind) unitKind = sub.unitKind;
      count++;
    }
    if (count > 0) amount = acc;
  }

  if (amount === undefined || !Number.isFinite(amount)) return undefined;
  return {
    amount: amount / basisFactor,
    unitKind,
    category: extractParamString(ent.args[6]),
  };
}

function parseCostQuantityEntity(ent: IfcEntityRecord): IfcQuantityValue | null {
  const map: Record<string, IfcQuantityValue["kind"]> = {
    IFCQUANTITYLENGTH: "length",
    IFCQUANTITYAREA: "area",
    IFCQUANTITYVOLUME: "volume",
    IFCQUANTITYCOUNT: "count",
    IFCQUANTITYWEIGHT: "weight",
    IFCQUANTITYTIME: "time",
  };
  const kind = map[ent.type.toUpperCase()];
  if (!kind) return null;
  const name = extractParamString(ent.args[0]) ?? ent.type;
  const value = extractParamNumber(ent.args[3]);
  if (value === undefined) return null;
  return { name, kind, value, entityId: ent.id };
}

function resolveCurrency(index: IfcDocumentIndex): string {
  for (const mu of index.entitiesByType.get("IFCMONETARYUNIT") ?? []) {
    const code = extractParamString(mu.args[0]);
    if (code) return code;
  }
  return "USD";
}

function resolveRateOverride(
  rateOverrides: Record<string, number> | undefined,
  ifcType: string,
  name: string,
  elementId: number,
  materials: readonly string[],
): number | undefined {
  if (!rateOverrides) return undefined;
  if (rateOverrides[`#${elementId}`] !== undefined) return rateOverrides[`#${elementId}`];
  const upperType = ifcType.toUpperCase();
  for (const [key, val] of Object.entries(rateOverrides)) {
    if (!Number.isFinite(val)) continue;
    if (key.toUpperCase() === upperType || key === name) return val;
  }
  for (const mat of materials) {
    const mUpper = mat.toUpperCase();
    for (const [key, val] of Object.entries(rateOverrides)) {
      if (Number.isFinite(val) && mUpper.includes(key.toUpperCase())) return val;
    }
  }
  return undefined;
}

/**
 * Computes a 5D quantity takeoff and cost estimate across an indexed IFC model and 3D meshes.
 *
 * Uses `Qto_*` base quantities when available and falls back to exact mesh volume/surface area
 * via `@modelscript/cad`'s `computeMeshVolumeAndArea` and AABB dimensions, incorporates explicit
 * `IFCCOSTITEM` / `IFCCOSTVALUE` entities when present, applies unit-rate catalog + `rateOverrides`,
 * and aggregates totals by IFC category and building storey.
 */
export function computeIfc5dCostTakeoff(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  rateOverrides?: Record<string, number>,
): Ifc5dCostReport {
  const meshById = new Map<number, IfcSerializedMesh>();
  for (const m of meshes) meshById.set(m.id, m);

  const storeyInfoMap = collectStoreyInfoMap(index);
  const currency = resolveCurrency(index);

  // Parse IFCCOSTITEMs and their IFCRELASSIGNSTOCONTROL links
  const costItems = index.entitiesByType.get("IFCCOSTITEM") ?? [];
  interface ParsedCostItem {
    id: number;
    name: string;
    costValues: ParsedCostValue[];
    quantities: IfcQuantityValue[];
    linkedElementIds: number[];
  }
  const parsedCostItems: ParsedCostItem[] = [];
  const costItemsByElementId = new Map<number, ParsedCostItem[]>();

  const assignedByControl = new Map<number, number[]>();
  for (const rel of index.entitiesByType.get("IFCRELASSIGNSTOCONTROL") ?? []) {
    const controlId = extractParamRef(rel.args[6]);
    if (controlId === undefined) continue;
    for (const item of extractParamList(rel.args[4])) {
      const objId = extractParamRef(item);
      if (objId !== undefined) pushMapArray(assignedByControl, controlId, objId);
    }
  }

  for (const ci of costItems) {
    const costValues: ParsedCostValue[] = [];
    for (const item of extractParamList(ci.args[7])) {
      const cvId = extractParamRef(item);
      if (cvId === undefined) continue;
      const cv = evaluateCostValueEntity(cvId, index);
      if (cv) costValues.push(cv);
    }
    const quantities: IfcQuantityValue[] = [];
    for (const item of extractParamList(ci.args[8])) {
      const qId = extractParamRef(item);
      if (qId === undefined) continue;
      const qEnt = index.entitiesById.get(qId);
      if (!qEnt) continue;
      const pq = parseCostQuantityEntity(qEnt);
      if (pq) quantities.push(pq);
    }
    const linkedElementIds = assignedByControl.get(ci.id) ?? [];
    const parsed: ParsedCostItem = {
      id: ci.id,
      name: extractParamString(ci.args[2]) ?? `CostItem_${ci.id}`,
      costValues,
      quantities,
      linkedElementIds,
    };
    parsedCostItems.push(parsed);
    for (const eid of linkedElementIds) {
      pushMapArray(costItemsByElementId, eid, parsed);
    }
  }

  // Collect all physical building/MEP elements
  const elementIds: number[] = [];
  const seenElemIds = new Set<number>();
  for (const m of meshes) {
    const ent = index.entitiesById.get(m.id);
    if (ent && !isPhysicalProductEntity(ent)) continue;
    if (!seenElemIds.has(m.id)) {
      seenElemIds.add(m.id);
      elementIds.push(m.id);
    }
  }
  for (const ent of index.entities) {
    if (!seenElemIds.has(ent.id) && isPhysicalProductEntity(ent)) {
      seenElemIds.add(ent.id);
      elementIds.push(ent.id);
    }
  }

  const lineItems: Ifc5dCostLineItem[] = [];
  let totalVolumeM3 = 0;
  let totalSurfaceAreaM2 = 0;

  for (const eid of elementIds) {
    const ent = index.entitiesById.get(eid);
    const mesh = meshById.get(eid);
    const ifcType = (ent?.type ?? mesh?.ifcType ?? "IFCBUILDINGELEMENTPROXY").toUpperCase();
    const name = ent ? getEntityName(ent, ifcType) : (mesh?.name ?? `Element_${eid}`);
    const storeyId = index.containedInStoreyByElementId.get(eid) ?? mesh?.storeyId;
    const storeyName =
      storeyId !== undefined ? (storeyInfoMap.get(storeyId)?.name ?? `Storey_${storeyId}`) : "Unassigned";

    const metrics = computeMeshMetrics(mesh);
    const linkedCostItems = costItemsByElementId.get(eid) ?? [];
    const primaryCostItem = linkedCostItems[0];
    const qto = extractQtoQuantities(index, eid, primaryCostItem?.quantities);

    const volumeM3 = qto.volumeM3 ?? metrics.volumeM3;
    let intrinsicAreaM2 = qto.areaM2;
    if (intrinsicAreaM2 === undefined) {
      // For planar openings/panels (doors, windows, roofs, coverings), prefer single-face opening/plan area
      if (
        ifcType.includes("WINDOW") ||
        ifcType.includes("DOOR") ||
        ifcType.includes("CURTAINWALL") ||
        ifcType.includes("ROOF") ||
        ifcType.includes("COVERING") ||
        ifcType.includes("PLATE")
      ) {
        if (ent && (ifcType.startsWith("IFCWINDOW") || ifcType.startsWith("IFCDOOR"))) {
          const h = extractParamNumber(ent.args[8]);
          const w = extractParamNumber(ent.args[9]);
          const lenScale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1;
          if (h !== undefined && w !== undefined && h > 0 && w > 0) {
            intrinsicAreaM2 = h * lenScale * (w * lenScale);
          }
        }
        if (intrinsicAreaM2 === undefined) {
          intrinsicAreaM2 = metrics.maxFaceAreaM2 > 0 ? metrics.maxFaceAreaM2 : metrics.surfaceAreaM2 * 0.5;
        }
      } else {
        intrinsicAreaM2 = metrics.surfaceAreaM2;
      }
    }
    const lengthM = qto.lengthM ?? metrics.maxDimM;

    const catalog = DEFAULT_COST_CATALOG[ifcType] ?? {
      unit: (volumeM3 > 0 ? "m3" : "ea") as Ifc5dCostUnit,
      rate: volumeM3 > 0 ? 250 : 200,
    };

    const primaryCv = primaryCostItem?.costValues[0];
    let unit: Ifc5dCostUnit = primaryCv?.unitKind ?? catalog.unit;
    let quantity = 1;
    let quantitySource: Ifc5dQuantitySource = "count";

    if (unit === "m3") {
      if (qto.volumeM3 !== undefined) {
        quantity = qto.volumeM3;
        quantitySource = "qto";
      } else if (mesh && mesh.indices.length >= 3) {
        quantity = metrics.volumeM3;
        quantitySource = "mesh";
      } else if (metrics.aabbVolumeM3 > 0) {
        quantity = metrics.aabbVolumeM3;
        quantitySource = "aabb";
      } else {
        unit = "ea";
        quantity = qto.count ?? 1;
        quantitySource = "count";
      }
    } else if (unit === "m2") {
      if (qto.areaM2 !== undefined) {
        quantity = qto.areaM2;
        quantitySource = "qto";
      } else if (intrinsicAreaM2 > 0) {
        quantity = intrinsicAreaM2;
        quantitySource = mesh && mesh.indices.length >= 3 ? "mesh" : "aabb";
      } else {
        unit = "ea";
        quantity = qto.count ?? 1;
        quantitySource = "count";
      }
    } else if (unit === "m") {
      if (qto.lengthM !== undefined) {
        quantity = qto.lengthM;
        quantitySource = "qto";
      } else if (lengthM > 0) {
        quantity = lengthM;
        quantitySource = "aabb";
      } else {
        unit = "ea";
        quantity = qto.count ?? 1;
        quantitySource = "count";
      }
    } else {
      quantity = qto.count ?? 1;
      quantitySource = qto.count !== undefined ? "qto" : "count";
    }

    const materials = index.materialsByElementId.get(eid) ?? [];
    const overrideRate = resolveRateOverride(rateOverrides, ifcType, name, eid, materials);

    let unitRate: number;
    if (overrideRate !== undefined) {
      unitRate = overrideRate;
    } else if (primaryCostItem && primaryCostItem.costValues.length > 0) {
      // Sum multiple cost components on the linked IFCCOSTITEM when present
      unitRate = primaryCostItem.costValues.reduce((acc, v) => acc + v.amount, 0);
      if (
        primaryCostItem.quantities.length === 0 &&
        primaryCv?.unitKind === undefined &&
        (primaryCv?.category ?? "").toUpperCase().includes("LUMP")
      ) {
        unit = "ea";
        quantity = 1;
        quantitySource = "cost-item";
      }
    } else {
      unitRate = catalog.rate;
    }

    const totalCost = round2(quantity * unitRate);
    totalVolumeM3 += volumeM3;
    totalSurfaceAreaM2 += metrics.surfaceAreaM2;

    lineItems.push({
      elementId: eid,
      name,
      ifcType,
      storeyId,
      storeyName,
      quantity: round4(quantity),
      unit,
      unitRate: round2(unitRate),
      totalCost,
      volumeM3: round4(volumeM3),
      surfaceAreaM2: round4(metrics.surfaceAreaM2),
      lengthM: round4(lengthM),
      quantitySource,
      costItemId: primaryCostItem?.id,
      costItemName: primaryCostItem?.name,
    });
  }

  // Account for standalone IFCCOSTITEMs not linked to any physical element
  for (const ci of parsedCostItems) {
    if (ci.linkedElementIds.length > 0) continue;
    const sumAmount = ci.costValues.reduce((acc, v) => acc + v.amount, 0);
    const firstQ = ci.quantities[0];
    const unit: Ifc5dCostUnit =
      firstQ?.kind === "volume" ? "m3" : firstQ?.kind === "area" ? "m2" : firstQ?.kind === "length" ? "m" : "ea";
    const quantity = firstQ ? firstQ.value : 1;
    const overrideRate = resolveRateOverride(rateOverrides, "IFCCOSTITEM", ci.name, ci.id, []);
    const unitRate = overrideRate ?? sumAmount;
    const totalCost = round2(quantity * unitRate);

    lineItems.push({
      elementId: ci.id,
      name: ci.name,
      ifcType: "IFCCOSTITEM",
      storeyName: "Project / General",
      quantity: round4(quantity),
      unit,
      unitRate: round2(unitRate),
      totalCost,
      volumeM3: unit === "m3" ? round4(quantity) : 0,
      surfaceAreaM2: unit === "m2" ? round4(quantity) : 0,
      lengthM: unit === "m" ? round4(quantity) : 0,
      quantitySource: "cost-item",
      costItemId: ci.id,
      costItemName: ci.name,
    });
  }

  // Aggregate by IFC category & storey
  const catMap = new Map<string, Ifc5dCategorySummary>();
  const storeyMap = new Map<string, Ifc5dStoreySummary>();
  let totalCost = 0;

  for (const item of lineItems) {
    totalCost += item.totalCost;

    let cat = catMap.get(item.ifcType);
    if (!cat) {
      cat = {
        ifcType: item.ifcType,
        elementCount: 0,
        unit: item.unit,
        totalQuantity: 0,
        totalVolumeM3: 0,
        totalAreaM2: 0,
        totalCost: 0,
      };
      catMap.set(item.ifcType, cat);
    }
    cat.elementCount += 1;
    cat.totalQuantity = round4(cat.totalQuantity + item.quantity);
    cat.totalVolumeM3 = round4(cat.totalVolumeM3 + item.volumeM3);
    cat.totalAreaM2 = round4(cat.totalAreaM2 + item.surfaceAreaM2);
    cat.totalCost = round2(cat.totalCost + item.totalCost);

    const sKey = item.storeyId !== undefined ? `S:${item.storeyId}` : `N:${item.storeyName}`;
    let st = storeyMap.get(sKey);
    if (!st) {
      st = {
        storeyId: item.storeyId,
        storeyName: item.storeyName,
        elevationM: item.storeyId !== undefined ? storeyInfoMap.get(item.storeyId)?.elevationM : undefined,
        elementCount: 0,
        totalCost: 0,
      };
      storeyMap.set(sKey, st);
    }
    st.elementCount += 1;
    st.totalCost = round2(st.totalCost + item.totalCost);
  }

  const byCategory = Array.from(catMap.values()).sort((a, b) => b.totalCost - a.totalCost);
  const byStorey = Array.from(storeyMap.values()).sort((a, b) => {
    if (a.elevationM !== undefined && b.elevationM !== undefined) return a.elevationM - b.elevationM;
    if (a.elevationM !== undefined) return -1;
    if (b.elevationM !== undefined) return 1;
    return a.storeyName.localeCompare(b.storeyName);
  });

  return {
    currency,
    totalCost: round2(totalCost),
    totalVolumeM3: round4(totalVolumeM3),
    totalSurfaceAreaM2: round4(totalSurfaceAreaM2),
    elementCount: elementIds.length,
    costItemCount: costItems.length,
    byCategory,
    byStorey,
    lineItems,
  };
}

// ── 6D Whole-Life Carbon (LCA: A1–A5 + B6) Engine ────────────────────────────

interface MaterialEpdEntry {
  epdCategory: string;
  densityKgPerM3: number;
  /** Cradle-to-gate product stage carbon factor (kgCO2e/kg). */
  a1ToA3KgCo2PerKg: number;
  /** Transport to site (A4) as fraction of A1–A3 (or mass-based transport factor). */
  a4FactorOfA1A3: number;
  /** Construction & site waste (A5) as fraction of A1–A3. */
  a5FactorOfA1A3: number;
}

const MATERIAL_EPD_TABLE: Array<{ keywords: string[]; epd: MaterialEpdEntry }> = [
  {
    keywords: ["ALUMINUM", "ALUMINIUM", "ALU"],
    epd: {
      epdCategory: "Aluminum",
      densityKgPerM3: 2700,
      a1ToA3KgCo2PerKg: 6.67,
      a4FactorOfA1A3: 0.03,
      a5FactorOfA1A3: 0.04,
    },
  },
  {
    keywords: ["COPPER", "BRASS", "BRONZE"],
    epd: {
      epdCategory: "Copper",
      densityKgPerM3: 8960,
      a1ToA3KgCo2PerKg: 2.71,
      a4FactorOfA1A3: 0.03,
      a5FactorOfA1A3: 0.04,
    },
  },
  {
    keywords: ["STEEL", "REBAR", "IRON", "STAINLESS", "METAL"],
    epd: {
      epdCategory: "Steel",
      densityKgPerM3: 7850,
      a1ToA3KgCo2PerKg: 1.55,
      a4FactorOfA1A3: 0.04,
      a5FactorOfA1A3: 0.04,
    },
  },
  {
    keywords: ["TIMBER", "WOOD", "GLULAM", "CLT", "PLYWOOD", "LUMBER", "OAK", "PINE", "SPRUCE"],
    epd: {
      epdCategory: "Timber",
      densityKgPerM3: 550,
      a1ToA3KgCo2PerKg: 0.31,
      a4FactorOfA1A3: 0.05,
      a5FactorOfA1A3: 0.05,
    },
  },
  {
    keywords: ["GLASS", "GLAZING"],
    epd: {
      epdCategory: "Glass",
      densityKgPerM3: 2500,
      a1ToA3KgCo2PerKg: 1.44,
      a4FactorOfA1A3: 0.04,
      a5FactorOfA1A3: 0.05,
    },
  },
  {
    keywords: ["GYPSUM", "PLASTERBOARD", "DRYWALL", "PLASTER"],
    epd: {
      epdCategory: "Gypsum",
      densityKgPerM3: 850,
      a1ToA3KgCo2PerKg: 0.39,
      a4FactorOfA1A3: 0.05,
      a5FactorOfA1A3: 0.08,
    },
  },
  {
    keywords: [
      "INSULATION",
      "MINERAL WOOL",
      "ROCKWOOL",
      "GLASSWOOL",
      "EPS",
      "XPS",
      "PIR",
      "POLYURETHANE",
      "FOAM",
      "FIBERGLASS",
    ],
    epd: {
      epdCategory: "Insulation",
      densityKgPerM3: 45,
      a1ToA3KgCo2PerKg: 1.86,
      a4FactorOfA1A3: 0.06,
      a5FactorOfA1A3: 0.06,
    },
  },
  {
    keywords: ["PVC", "HDPE", "PLASTIC", "POLYMER", "VINYL", "EPDM"],
    epd: {
      epdCategory: "Plastic",
      densityKgPerM3: 1380,
      a1ToA3KgCo2PerKg: 3.1,
      a4FactorOfA1A3: 0.04,
      a5FactorOfA1A3: 0.05,
    },
  },
  {
    keywords: ["BRICK", "MASONRY", "CMU", "BLOCKWORK", "TERRACOTTA", "CERAMIC", "TILE"],
    epd: {
      epdCategory: "Brick / Masonry",
      densityKgPerM3: 1900,
      a1ToA3KgCo2PerKg: 0.24,
      a4FactorOfA1A3: 0.06,
      a5FactorOfA1A3: 0.05,
    },
  },
  {
    keywords: ["ASPHALT", "BITUMEN"],
    epd: {
      epdCategory: "Asphalt",
      densityKgPerM3: 2300,
      a1ToA3KgCo2PerKg: 0.07,
      a4FactorOfA1A3: 0.06,
      a5FactorOfA1A3: 0.05,
    },
  },
  {
    keywords: ["STONE", "GRANITE", "MARBLE", "LIMESTONE", "SLATE"],
    epd: {
      epdCategory: "Stone",
      densityKgPerM3: 2600,
      a1ToA3KgCo2PerKg: 0.08,
      a4FactorOfA1A3: 0.06,
      a5FactorOfA1A3: 0.04,
    },
  },
  {
    keywords: ["CONCRETE", "CEMENT", "MORTAR", "SCREED", "PRECAST", "CAST-IN-PLACE"],
    epd: {
      epdCategory: "Concrete",
      densityKgPerM3: 2400,
      a1ToA3KgCo2PerKg: 0.13,
      a4FactorOfA1A3: 0.05,
      a5FactorOfA1A3: 0.05,
    },
  },
];

const DEFAULT_CONCRETE_EPD = MATERIAL_EPD_TABLE[MATERIAL_EPD_TABLE.length - 1]!.epd;

function resolveMaterialEpd(materialName: string, ifcType: string): MaterialEpdEntry {
  const upper = materialName.toUpperCase();
  for (const row of MATERIAL_EPD_TABLE) {
    for (const kw of row.keywords) {
      if (upper.includes(kw)) return row.epd;
    }
  }
  const typeUpper = ifcType.toUpperCase();
  if (typeUpper.includes("WINDOW") || typeUpper.includes("CURTAINWALL")) {
    return MATERIAL_EPD_TABLE.find((r) => r.epd.epdCategory === "Glass")!.epd;
  }
  if (typeUpper.includes("DOOR")) {
    return MATERIAL_EPD_TABLE.find((r) => r.epd.epdCategory === "Timber")!.epd;
  }
  if (
    typeUpper.includes("DUCT") ||
    typeUpper.includes("PIPE") ||
    typeUpper.includes("FLOW") ||
    typeUpper.includes("EQUIPMENT")
  ) {
    return MATERIAL_EPD_TABLE.find((r) => r.epd.epdCategory === "Steel")!.epd;
  }
  if (typeUpper.includes("COVERING")) {
    return MATERIAL_EPD_TABLE.find((r) => r.epd.epdCategory === "Gypsum")!.epd;
  }
  return DEFAULT_CONCRETE_EPD;
}

function inferDefaultMaterialName(ifcType: string): string {
  const u = ifcType.toUpperCase();
  if (u.includes("WINDOW") || u.includes("CURTAINWALL")) return "Glass";
  if (u.includes("DOOR")) return "Timber";
  if (
    u.includes("DUCT") ||
    u.includes("PIPE") ||
    u.includes("CABLE") ||
    u.includes("FLOW") ||
    u.includes("EQUIPMENT")
  ) {
    return "Steel";
  }
  if (u.includes("COVERING")) return "Gypsum";
  return "Concrete";
}

/**
 * Computes 6D Whole-Life Carbon (EN 15978 modules A1–A5 embodied + B6 operational)
 * for an indexed IFC model and compiled 3D meshes.
 *
 * - **A1–A5**: Resolves element material stacks via `extractMaterialLayerStack` and
 *   `materialsByElementId`, computes layer masses from mesh/Qto volumes, and applies
 *   material EPD factors (`Concrete`, `Steel`, `Timber`, `Glass`, `Gypsum`, `Aluminum`, `Insulation`, etc.).
 * - **B6**: Lowers spaces and space boundaries via `lowerIfcToThermalDae` to extract envelope
 *   heat-loss conductance (W/K), computes annual transmission energy demand over `heatingDegreeDays`,
 *   and multiplies by `gridCarbonKgPerKwh` × `lifespanYears` (default 60 years).
 */
export function computeIfc6dWholeLifeCarbon(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  options?: Ifc6dCarbonOptions,
): Ifc6dCarbonReport {
  const lifespanYears = options?.lifespanYears ?? 60;
  const gridCarbonKgPerKwh = options?.gridCarbonKgPerKwh ?? 0.25;
  const heatingDegreeDays = options?.heatingDegreeDays ?? 2200;
  const targetKgCo2PerM2 = options?.targetKgCo2PerM2 ?? 800;

  const meshById = new Map<number, IfcSerializedMesh>();
  for (const m of meshes) meshById.set(m.id, m);

  // 1. Operational thermal model via lowerIfcToThermalDae
  const thermal = lowerIfcToThermalDae(index);

  // Determine Gross Internal Floor Area (GIA, m2)
  let floorAreaM2 = 0;
  for (const zone of thermal.zones) {
    floorAreaM2 += zone.floorAreaM2;
  }
  if (floorAreaM2 <= 0) {
    // Fallback to floor slab footprint area
    for (const slab of index.entitiesByType.get("IFCSLAB") ?? []) {
      const predef = (extractParamString(slab.args[8]) ?? "").toUpperCase();
      if (predef === "ROOF") continue;
      const qto = extractQtoQuantities(index, slab.id);
      if (qto.areaM2 !== undefined && qto.areaM2 > 0) {
        floorAreaM2 += qto.areaM2;
      } else {
        const m = meshById.get(slab.id);
        if (m) {
          floorAreaM2 += Math.max(0, (m.aabb.max[0] - m.aabb.min[0]) * (m.aabb.max[1] - m.aabb.min[1]));
        }
      }
    }
  }
  if (floorAreaM2 <= 0 && meshes.length > 0) {
    const overall = mergeAabbs(meshes.map((m) => m.aabb));
    if (overall) {
      floorAreaM2 = Math.max(1, (overall.max[0] - overall.min[0]) * (overall.max[1] - overall.min[1]));
    }
  }
  if (floorAreaM2 <= 0) floorAreaM2 = 1;

  // 2. Collect physical building/MEP elements for A1–A5 embodied carbon
  const elementIds: number[] = [];
  const seenElemIds = new Set<number>();
  for (const m of meshes) {
    const ent = index.entitiesById.get(m.id);
    if (ent && !isPhysicalProductEntity(ent)) continue;
    if (!seenElemIds.has(m.id)) {
      seenElemIds.add(m.id);
      elementIds.push(m.id);
    }
  }
  for (const ent of index.entities) {
    if (!seenElemIds.has(ent.id) && isPhysicalProductEntity(ent)) {
      seenElemIds.add(ent.id);
      elementIds.push(ent.id);
    }
  }

  const matAgg = new Map<
    string,
    {
      material: string;
      epdCategory: string;
      volumeM3: number;
      massKg: number;
      a1ToA3KgCo2e: number;
      a4KgCo2e: number;
      a5KgCo2e: number;
    }
  >();

  const byElement: Ifc6dElementCarbonItem[] = [];
  let totalA1A3 = 0;
  let totalA4 = 0;
  let totalA5 = 0;

  for (const eid of elementIds) {
    const ent = index.entitiesById.get(eid);
    const mesh = meshById.get(eid);
    const ifcType = (ent?.type ?? mesh?.ifcType ?? "IFCBUILDINGELEMENTPROXY").toUpperCase();
    const name = ent ? getEntityName(ent, ifcType) : (mesh?.name ?? `Element_${eid}`);
    const storeyId = index.containedInStoreyByElementId.get(eid) ?? mesh?.storeyId;

    const metrics = computeMeshMetrics(mesh);
    const qto = extractQtoQuantities(index, eid);
    const elementVolumeM3 = qto.volumeM3 ?? metrics.volumeM3;

    // Resolve material layer stack (thickness-weighted when available)
    const layers = extractMaterialLayerStack(eid, index).filter((l) => !l.isVentilated);
    const fallbackMatNames = index.materialsByElementId.get(eid) ?? [];

    interface LayerAllocation {
      materialName: string;
      volumeM3: number;
    }
    const allocations: LayerAllocation[] = [];

    if (layers.length > 0) {
      const totalThickness = layers.reduce((acc, l) => acc + Math.max(0, l.thicknessM), 0);
      if (totalThickness > 1e-9) {
        if (elementVolumeM3 > 1e-9) {
          for (const l of layers) {
            const share = Math.max(0, l.thicknessM) / totalThickness;
            if (share > 0) {
              allocations.push({ materialName: l.materialName, volumeM3: elementVolumeM3 * share });
            }
          }
        } else {
          const areaM2 = qto.areaM2 ?? (metrics.maxFaceAreaM2 > 0 ? metrics.maxFaceAreaM2 : 1);
          for (const l of layers) {
            if (l.thicknessM > 0) {
              allocations.push({ materialName: l.materialName, volumeM3: areaM2 * l.thicknessM });
            }
          }
        }
      } else if (elementVolumeM3 > 0) {
        const volEach = elementVolumeM3 / layers.length;
        for (const l of layers) {
          allocations.push({ materialName: l.materialName, volumeM3: volEach });
        }
      }
    }

    if (allocations.length === 0 && fallbackMatNames.length > 0 && elementVolumeM3 > 0) {
      const volEach = elementVolumeM3 / fallbackMatNames.length;
      for (const mName of fallbackMatNames) {
        allocations.push({ materialName: mName, volumeM3: volEach });
      }
    }

    if (allocations.length === 0 && elementVolumeM3 > 0) {
      allocations.push({ materialName: inferDefaultMaterialName(ifcType), volumeM3: elementVolumeM3 });
    }

    let elemMassKg = 0;
    let elemVolM3 = 0;
    let elemA1A3 = 0;
    let elemA4 = 0;
    let elemA5 = 0;
    const elemMaterials: string[] = [];

    for (const alloc of allocations) {
      const epd = resolveMaterialEpd(alloc.materialName, ifcType);
      const massKg = alloc.volumeM3 * epd.densityKgPerM3;
      const a1a3 = massKg * epd.a1ToA3KgCo2PerKg;
      const a4 = a1a3 * epd.a4FactorOfA1A3;
      const a5 = a1a3 * epd.a5FactorOfA1A3;

      elemVolM3 += alloc.volumeM3;
      elemMassKg += massKg;
      elemA1A3 += a1a3;
      elemA4 += a4;
      elemA5 += a5;
      if (!elemMaterials.includes(alloc.materialName)) {
        elemMaterials.push(alloc.materialName);
      }

      const aggKey = epd.epdCategory;
      let agg = matAgg.get(aggKey);
      if (!agg) {
        agg = {
          material: epd.epdCategory,
          epdCategory: epd.epdCategory,
          volumeM3: 0,
          massKg: 0,
          a1ToA3KgCo2e: 0,
          a4KgCo2e: 0,
          a5KgCo2e: 0,
        };
        matAgg.set(aggKey, agg);
      }
      agg.volumeM3 += alloc.volumeM3;
      agg.massKg += massKg;
      agg.a1ToA3KgCo2e += a1a3;
      agg.a4KgCo2e += a4;
      agg.a5KgCo2e += a5;
    }

    totalA1A3 += elemA1A3;
    totalA4 += elemA4;
    totalA5 += elemA5;

    byElement.push({
      elementId: eid,
      name,
      ifcType,
      storeyId,
      volumeM3: round4(elemVolM3),
      massKg: round2(elemMassKg),
      materials: elemMaterials,
      a1ToA3KgCo2e: round2(elemA1A3),
      a4KgCo2e: round2(elemA4),
      a5KgCo2e: round2(elemA5),
      a1ToA5KgCo2e: round2(elemA1A3 + elemA4 + elemA5),
    });
  }

  const a1ToA5KgCo2e = totalA1A3 + totalA4 + totalA5;

  // 3. B6 Operational Carbon from thermal DAE conductance
  let totalConductanceWPerK = 0;
  for (const zone of thermal.zones) {
    totalConductanceWPerK += zone.totalConductanceWPerK;
  }
  if (totalConductanceWPerK <= 0 && thermal.zones.length > 0) {
    // Fallback if spaces exist without IFCRELSPACEBOUNDARY
    for (const zone of thermal.zones) {
      const estWallArea = 4 * Math.sqrt(zone.floorAreaM2) * zone.heightM;
      totalConductanceWPerK += estWallArea * 0.35 + zone.floorAreaM2 * 0.3;
    }
  }

  // E_annual (kWh/yr) = H (W/K) * HDD (K·day/yr) * 24 (h/day) / 1000 (W/kW)
  const annualEnergyKwh = (totalConductanceWPerK * heatingDegreeDays * 24) / 1000;
  const annualCarbonKgCo2e = annualEnergyKwh * gridCarbonKgPerKwh;
  const b6KgCo2e = annualCarbonKgCo2e * lifespanYears;

  const totalWholeLifeKgCo2e = a1ToA5KgCo2e + b6KgCo2e;
  const embodiedKgCo2PerM2 = a1ToA5KgCo2e / floorAreaM2;
  const operationalKgCo2PerM2 = b6KgCo2e / floorAreaM2;
  const wholeLifeKgCo2PerM2 = totalWholeLifeKgCo2e / floorAreaM2;
  const budgetMarginKgCo2PerM2 = targetKgCo2PerM2 - wholeLifeKgCo2PerM2;

  const byMaterial: Ifc6dMaterialBreakdown[] = Array.from(matAgg.values())
    .map((m) => {
      const a1ToA5 = m.a1ToA3KgCo2e + m.a4KgCo2e + m.a5KgCo2e;
      return {
        material: m.material,
        epdCategory: m.epdCategory,
        volumeM3: round4(m.volumeM3),
        massKg: round2(m.massKg),
        a1ToA3KgCo2e: round2(m.a1ToA3KgCo2e),
        a4KgCo2e: round2(m.a4KgCo2e),
        a5KgCo2e: round2(m.a5KgCo2e),
        a1ToA5KgCo2e: round2(a1ToA5),
        sharePercent: a1ToA5KgCo2e > 0 ? round2((a1ToA5 / a1ToA5KgCo2e) * 100) : 0,
      };
    })
    .sort((a, b) => b.a1ToA5KgCo2e - a.a1ToA5KgCo2e);

  return {
    floorAreaM2: round2(floorAreaM2),
    lifespanYears,
    gridCarbonKgPerKwh,
    heatingDegreeDays,
    a1ToA3KgCo2e: round2(totalA1A3),
    a4KgCo2e: round2(totalA4),
    a5KgCo2e: round2(totalA5),
    a1ToA5KgCo2e: round2(a1ToA5KgCo2e),
    b6KgCo2e: round2(b6KgCo2e),
    totalWholeLifeKgCo2e: round2(totalWholeLifeKgCo2e),
    embodiedKgCo2PerM2: round2(embodiedKgCo2PerM2),
    operationalKgCo2PerM2: round2(operationalKgCo2PerM2),
    wholeLifeKgCo2PerM2: round2(wholeLifeKgCo2PerM2),
    targetKgCo2PerM2,
    netZeroCompliant: wholeLifeKgCo2PerM2 <= targetKgCo2PerM2,
    budgetMarginKgCo2PerM2: round2(budgetMarginKgCo2PerM2),
    thermalSummary: {
      zoneCount: thermal.zoneCount,
      totalConductanceWPerK: round4(totalConductanceWPerK),
      annualEnergyKwh: round2(annualEnergyKwh),
      annualCarbonKgCo2e: round2(annualCarbonKgCo2e),
    },
    byMaterial,
    byElement,
  };
}
