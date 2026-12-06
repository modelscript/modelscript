// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Indoor CFD Exporter (SU2 `.cfg`, OpenFOAM `blockMeshDict`, Fanger PMV/PPD).
 *
 * Extracts `IFCSPACE` fluid cavities, `IFCDUCTFITTING`/`IFCAIRTERMINAL` supply & exhaust
 * patches, and `IFCDOOR`/`IFCWINDOW` envelope patches into SU2 and OpenFOAM inputs,
 * plus analytical ACH, Reynolds number, and ISO 7730 Fanger PMV/PPD thermal comfort scores.
 */

import { compileIfcToMeshes } from "@modelscript/cad/ifc-compiler";
import { extractParamString } from "../ifc-utils.js";
import type { IfcDocumentIndex, IfcEntityRecord, IfcSerializedMesh } from "../types.js";

/** Configuration options for {@link exportIfcToIndoorCfd}. */
export interface CfdExportOptions {
  /** Air density in kg/m³ (default `1.204` at 20 °C). */
  airDensityKgM3?: number | undefined;
  /** Air dynamic viscosity in Pa·s (default `1.825e-5`). */
  dynamicViscosityPaS?: number | undefined;
  /** Default diffuser supply velocity in m/s (default `1.8`). */
  supplyAirVelocityMs?: number | undefined;
  /** Supply air temperature in °C (default `18.0`). */
  supplyAirTempC?: number | undefined;
  /** Ambient indoor air temperature in °C when not specified on space (default `22.0`). */
  airTemperatureC?: number | undefined;
  /** Mean radiant temperature in °C when not derived from envelope (default `22.0`). */
  meanRadiantTempC?: number | undefined;
  /** Relative humidity percentage in `[0, 100]` (default `50.0`). */
  relativeHumidityPct?: number | undefined;
  /** Metabolic rate in met (default `1.2` for light office work). */
  metabolicRateMet?: number | undefined;
  /** Clothing insulation in clo (default `0.7` for standard indoor attire). */
  clothingInsulationClo?: number | undefined;
  /** Outdoor design temperature in °C for envelope heat flux markers (default `10.0`). */
  outdoorTempC?: number | undefined;
  /** Target hexahedral cell size in meters for OpenFOAM `blockMeshDict` (default `0.25`). */
  cellSizeM?: number | undefined;
  /** Default design ventilation ACH when a space contains no explicit air terminal (default `4.0`). */
  defaultDesignAch?: number | undefined;
}

/** Boundary patch extracted from HVAC terminals, doors, windows, or envelope walls. */
export interface CfdPatchSummary {
  entityId: number;
  globalId?: string | undefined;
  name: string;
  ifcType: string;
  role: "inlet" | "outlet" | "window" | "door" | "wall";
  markerName: string;
  aabb: {
    min: [number, number, number];
    max: [number, number, number];
  };
  areaM2: number;
  uValueWPerM2K?: number | undefined;
  isExternal?: boolean | undefined;
  flowRateM3s?: number | undefined;
  velocityMs?: number | undefined;
}

/** Analytical fluid dynamics and ISO 7730 thermal comfort metrics for an `IFCSPACE`. */
export interface CfdSpaceComfortMetrics {
  spaceId: number;
  globalId?: string | undefined;
  name: string;
  aabb: {
    min: [number, number, number];
    max: [number, number, number];
  };
  floorAreaM2: number;
  volumeM3: number;
  heightM: number;
  assignedTerminals: string[];
  supplyFlowRateM3s: number;
  ach: number;
  characteristicVelocityMs: number;
  reynoldsNumber: number;
  airTempC: number;
  meanRadiantTempC: number;
  relativeHumidityPct: number;
  pmv: number;
  ppd: number;
  thermalComfortCategory: "A" | "B" | "C" | "Outside";
}

/** Complete CFD export result returned by {@link exportIfcToIndoorCfd}. */
export interface IfcCfdExportResult {
  su2Config: string;
  openFoamBlockMeshDict: string;
  domainAabb: {
    min: [number, number, number];
    max: [number, number, number];
  };
  meshResolution: [number, number, number];
  spaces: CfdSpaceComfortMetrics[];
  patches: CfdPatchSummary[];
  inletCount: number;
  outletCount: number;
  openingPatchCount: number;
}

function sanitizeMarker(raw: string, fallback: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    const ok = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95;
    out += ok ? raw[i]! : "_";
  }
  return out.length > 0 ? out : fallback;
}

function getPropertyNumber(index: IfcDocumentIndex, entityId: number, propName: string): number | undefined {
  for (const pset of index.propertySetsByElementId.get(entityId) ?? []) {
    const prop = pset.properties[propName];
    if (prop && typeof prop.value === "number" && Number.isFinite(prop.value)) {
      return prop.value;
    }
  }
  return undefined;
}

function getPropertyBoolean(index: IfcDocumentIndex, entityId: number, propName: string): boolean | undefined {
  for (const pset of index.propertySetsByElementId.get(entityId) ?? []) {
    const prop = pset.properties[propName];
    if (prop && typeof prop.value === "boolean") {
      return prop.value;
    }
  }
  return undefined;
}

function getQuantityNumber(index: IfcDocumentIndex, entityId: number, qName: string): number | undefined {
  for (const qto of index.quantitiesByElementId.get(entityId) ?? []) {
    const q = qto.quantities[qName];
    if (q && Number.isFinite(q.value)) {
      return q.value;
    }
  }
  return undefined;
}

function aabbContainsOrNearPoint(
  aabb: { min: [number, number, number]; max: [number, number, number] },
  pt: [number, number, number],
  tol = 0.25,
): boolean {
  return (
    pt[0] >= aabb.min[0] - tol &&
    pt[0] <= aabb.max[0] + tol &&
    pt[1] >= aabb.min[1] - tol &&
    pt[1] <= aabb.max[1] + tol &&
    pt[2] >= aabb.min[2] - tol &&
    pt[2] <= aabb.max[2] + tol
  );
}

function computeAabbFaceArea(aabb: { min: [number, number, number]; max: [number, number, number] }): number {
  const dx = Math.max(aabb.max[0] - aabb.min[0], 0.02);
  const dy = Math.max(aabb.max[1] - aabb.min[1], 0.02);
  const dz = Math.max(aabb.max[2] - aabb.min[2], 0.02);
  const faces = [dx * dy, dx * dz, dy * dz];
  faces.sort((a, b) => b - a);
  return faces[0]!;
}

function classifyTerminalRole(
  index: IfcDocumentIndex,
  entity: IfcEntityRecord | undefined,
  name: string,
): "inlet" | "outlet" {
  const lower = name.toLowerCase();
  if (lower.includes("exhaust") || lower.includes("return") || lower.includes("extract") || lower.includes("outlet")) {
    return "outlet";
  }
  if (lower.includes("supply") || lower.includes("diffuser") || lower.includes("inlet") || lower.includes("intake")) {
    return "inlet";
  }

  // Check connected system name
  if (entity) {
    for (const sysId of index.systemsByElementId.get(entity.id) ?? []) {
      const sysEnt = index.entitiesById.get(sysId);
      const sysName = (sysEnt ? extractParamString(sysEnt.args[2]) : undefined)?.toLowerCase() ?? "";
      if (sysName.includes("exhaust") || sysName.includes("return")) return "outlet";
      if (sysName.includes("supply")) return "inlet";
    }
    const predefined = (extractParamString(entity.args[8]) ?? "").toUpperCase();
    if (predefined === "EXHAUST" || predefined === "RETURN") return "outlet";
  }

  return "inlet";
}

/**
 * ISO 7730 Fanger PMV / PPD thermal comfort solver.
 */
function computeFangerPmvPpd(params: { ta: number; tr: number; vel: number; rh: number; met: number; clo: number }): {
  pmv: number;
  ppd: number;
} {
  const { ta, tr, vel, rh, met, clo } = params;
  const pa = rh * 10 * Math.exp(16.6536 - 4030.183 / (ta + 235));
  const icl = 0.155 * clo;
  const m = met * 58.15;
  const w = 0;
  const mw = m - w;
  const fcl = icl <= 0.078 ? 1 + 1.29 * icl : 1.05 + 0.645 * icl;
  const hcf = 12.1 * Math.sqrt(Math.max(vel, 0.01));
  const taa = ta + 273.15;
  const tra = tr + 273.15;
  const tcla = taa + (35.5 - ta) / (3.5 * icl + 0.1);

  const p1 = icl * fcl;
  const p2 = p1 * 3.96;
  const p3 = p1 * 100;
  const p4 = p1 * taa;
  const p5 = 308.7 - 0.028 * mw + p2 * Math.pow(tra / 100, 4);

  let xn = tcla / 100;
  let xf = xn;
  let hc = hcf;

  for (let iter = 0; iter < 150; iter++) {
    xf = 0.5 * (xf + xn);
    const hcn = 2.38 * Math.pow(Math.abs(100 * xf - taa), 0.25);
    hc = Math.max(hcf, hcn);
    xn = (p5 + p4 * hc - p2 * Math.pow(xf, 4)) / (100 + p3 * hc);
    if (Math.abs(xn - xf) <= 1e-6) break;
  }

  const tcl = 100 * xn - 273.15;
  const hl1 = 3.05e-3 * (5733 - 6.99 * mw - pa);
  const hl2 = mw > 58.15 ? 0.42 * (mw - 58.15) : 0;
  const hl3 = 1.7e-5 * m * (5867 - pa);
  const hl4 = 0.0014 * m * (34 - ta);
  const hl5 = 3.96 * fcl * (Math.pow(xn, 4) - Math.pow(tra / 100, 4));
  const hl6 = fcl * hc * (tcl - ta);

  const ts = 0.303 * Math.exp(-0.036 * m) + 0.028;
  const rawPmv = ts * (mw - hl1 - hl2 - hl3 - hl4 - hl5 - hl6);
  const pmv = Math.max(-5, Math.min(5, rawPmv));
  const ppd = Math.min(100, Math.max(5, 100 - 95 * Math.exp(-0.03353 * Math.pow(pmv, 4) - 0.2179 * pmv * pmv)));

  return {
    pmv: Number(pmv.toFixed(4)),
    ppd: Number(ppd.toFixed(2)),
  };
}

function classifyComfortCategory(pmv: number): "A" | "B" | "C" | "Outside" {
  const abs = Math.abs(pmv);
  if (abs <= 0.2) return "A";
  if (abs <= 0.5) return "B";
  if (abs <= 0.7) return "C";
  return "Outside";
}

/**
 * Exports `IFCSPACE` fluid domains, HVAC terminal supply/exhaust patches, and
 * `IFCDOOR`/`IFCWINDOW`/wall boundary patches to SU2 `.cfg` and OpenFOAM `blockMeshDict`,
 * plus per-space ACH, Reynolds, and Fanger PMV/PPD comfort scores.
 */
export function exportIfcToIndoorCfd(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  options: CfdExportOptions = {},
): IfcCfdExportResult {
  const rho = options.airDensityKgM3 ?? 1.204;
  const mu = options.dynamicViscosityPaS ?? 1.825e-5;
  const nu = mu / rho;
  const defaultSupplyVel = options.supplyAirVelocityMs ?? 1.8;
  const supplyTempC = options.supplyAirTempC ?? 18.0;
  const defaultAirTempC = options.airTemperatureC ?? 22.0;
  const defaultMrtC = options.meanRadiantTempC;
  const rhPct = options.relativeHumidityPct ?? 50.0;
  const met = options.metabolicRateMet ?? 1.2;
  const clo = options.clothingInsulationClo ?? 0.7;
  const outdoorTempC = options.outdoorTempC ?? 10.0;
  const cellSizeM = Math.max(0.05, options.cellSizeM ?? 0.25);
  const defaultDesignAch = options.defaultDesignAch ?? 4.0;

  const meshById = new Map<number, IfcSerializedMesh>();
  for (const m of meshes) {
    meshById.set(m.id, m);
  }

  // Compile spaces (and any missing terminals/openings) when caller passed default meshes without spaces
  const spaceEntities = index.entitiesByType.get("IFCSPACE") ?? [];
  const missingNeededIds = new Set<number>();
  for (const sp of spaceEntities) {
    if (!meshById.has(sp.id)) missingNeededIds.add(sp.id);
  }
  for (const t of ["IFCDUCTFITTING", "IFCAIRTERMINAL", "IFCDOOR", "IFCWINDOW", "IFCWALL"]) {
    for (const ent of index.entitiesByType.get(t) ?? []) {
      if (!meshById.has(ent.id)) missingNeededIds.add(ent.id);
    }
  }
  if (missingNeededIds.size > 0) {
    const compiled = compileIfcToMeshes(index, { includeSpaces: true, applyVoids: false });
    for (const m of compiled) {
      if (!meshById.has(m.id)) {
        meshById.set(m.id, m);
      }
    }
  }

  // 1. Collect fluid cavity AABBs for each IFCSPACE
  interface SpaceCavity {
    id: number;
    globalId?: string | undefined;
    name: string;
    aabb: { min: [number, number, number]; max: [number, number, number] };
    floorAreaM2: number;
    volumeM3: number;
    heightM: number;
  }

  const cavities: SpaceCavity[] = [];
  let cursorX = 0;
  for (const sp of spaceEntities) {
    const spMesh = meshById.get(sp.id);
    const spName = extractParamString(sp.args[2]) ?? sp.rawId;
    const spGuid = extractParamString(sp.args[0]);
    const qArea = getQuantityNumber(index, sp.id, "NetFloorArea") ?? getQuantityNumber(index, sp.id, "GrossFloorArea");
    const qVol = getQuantityNumber(index, sp.id, "GrossVolume") ?? getQuantityNumber(index, sp.id, "NetVolume");
    const qHeight = getQuantityNumber(index, sp.id, "Height");

    let aabb: { min: [number, number, number]; max: [number, number, number] };
    if (spMesh) {
      aabb = {
        min: [...spMesh.aabb.min] as [number, number, number],
        max: [...spMesh.aabb.max] as [number, number, number],
      };
    } else {
      const h = qHeight ?? 3.0;
      const area = qArea ?? (qVol !== undefined ? qVol / h : 25.0);
      const side = Math.sqrt(Math.max(area, 1.0));
      aabb = {
        min: [cursorX, 0, 0],
        max: [cursorX + side, side, h],
      };
      cursorX += side + 0.5;
    }

    const dx = Math.max(aabb.max[0] - aabb.min[0], 0.5);
    const dy = Math.max(aabb.max[1] - aabb.min[1], 0.5);
    const dz = Math.max(aabb.max[2] - aabb.min[2], 0.5);

    const floorAreaM2 = qArea ?? dx * dy;
    const heightM = qHeight ?? dz;
    const volumeM3 = qVol ?? floorAreaM2 * heightM;

    cavities.push({
      id: sp.id,
      ...(spGuid !== undefined ? { globalId: spGuid } : {}),
      name: spName,
      aabb,
      floorAreaM2,
      volumeM3,
      heightM,
    });
  }

  // 2. Extract supply/exhaust patches and door/window/wall boundary patches
  const patches: CfdPatchSummary[] = [];

  for (const terminalType of ["IFCDUCTFITTING", "IFCAIRTERMINAL"] as const) {
    for (const ent of index.entitiesByType.get(terminalType) ?? []) {
      const m = meshById.get(ent.id);
      if (!m) continue;
      const role = classifyTerminalRole(index, ent, m.name);
      const areaM2 = Math.max(computeAabbFaceArea(m.aabb), 0.02);
      const velocityMs = defaultSupplyVel;
      const flowRateM3s = areaM2 * velocityMs;
      patches.push({
        entityId: ent.id,
        ...(m.globalId !== undefined ? { globalId: m.globalId } : {}),
        name: m.name,
        ifcType: m.ifcType,
        role,
        markerName: sanitizeMarker(`${role}_${m.name}_${ent.id}`, `${role}_${ent.id}`),
        aabb: {
          min: [...m.aabb.min] as [number, number, number],
          max: [...m.aabb.max] as [number, number, number],
        },
        areaM2,
        flowRateM3s,
        velocityMs,
      });
    }
  }

  for (const openingType of ["IFCWINDOW", "IFCDOOR"] as const) {
    for (const ent of index.entitiesByType.get(openingType) ?? []) {
      const m = meshById.get(ent.id);
      if (!m) continue;
      const role = openingType === "IFCWINDOW" ? "window" : "door";
      const areaM2 = Math.max(computeAabbFaceArea(m.aabb), 0.1);
      const uValue = getPropertyNumber(index, ent.id, "ThermalTransmittance") ?? (role === "window" ? 1.4 : 2.0);
      const isExternal = getPropertyBoolean(index, ent.id, "IsExternal") ?? role === "window";
      patches.push({
        entityId: ent.id,
        ...(m.globalId !== undefined ? { globalId: m.globalId } : {}),
        name: m.name,
        ifcType: m.ifcType,
        role,
        markerName: sanitizeMarker(`${role}_${m.name}_${ent.id}`, `${role}_${ent.id}`),
        aabb: {
          min: [...m.aabb.min] as [number, number, number],
          max: [...m.aabb.max] as [number, number, number],
        },
        areaM2,
        uValueWPerM2K: uValue,
        isExternal,
      });
    }
  }

  for (const ent of index.entitiesByType.get("IFCWALL") ?? []) {
    const m = meshById.get(ent.id);
    if (!m) continue;
    const areaM2 = Math.max(computeAabbFaceArea(m.aabb), 0.5);
    const uValue = getPropertyNumber(index, ent.id, "ThermalTransmittance") ?? 0.28;
    const isExternal = getPropertyBoolean(index, ent.id, "IsExternal") ?? true;
    patches.push({
      entityId: ent.id,
      ...(m.globalId !== undefined ? { globalId: m.globalId } : {}),
      name: m.name,
      ifcType: m.ifcType,
      role: "wall",
      markerName: sanitizeMarker(`wall_${m.name}_${ent.id}`, `wall_${ent.id}`),
      aabb: {
        min: [...m.aabb.min] as [number, number, number],
        max: [...m.aabb.max] as [number, number, number],
      },
      areaM2,
      uValueWPerM2K: uValue,
      isExternal,
    });
  }

  // 3. Domain AABB covering all spaces (fallback to patches if model has no IFCSPACE)
  const domainMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const domainMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const domainItems = cavities.length > 0 ? cavities : patches;
  for (const item of domainItems) {
    for (let k = 0; k < 3; k++) {
      if (item.aabb.min[k]! < domainMin[k]!) domainMin[k] = item.aabb.min[k]!;
      if (item.aabb.max[k]! > domainMax[k]!) domainMax[k] = item.aabb.max[k]!;
    }
  }
  if (!Number.isFinite(domainMin[0])) {
    domainMin[0] = 0;
    domainMin[1] = 0;
    domainMin[2] = 0;
    domainMax[0] = 6;
    domainMax[1] = 6;
    domainMax[2] = 3;
  }

  const domainDx = Math.max(domainMax[0] - domainMin[0], 0.5);
  const domainDy = Math.max(domainMax[1] - domainMin[1], 0.5);
  const domainDz = Math.max(domainMax[2] - domainMin[2], 0.5);
  const meshResolution: [number, number, number] = [
    Math.min(120, Math.max(4, Math.round(domainDx / cellSizeM))),
    Math.min(120, Math.max(4, Math.round(domainDy / cellSizeM))),
    Math.min(120, Math.max(4, Math.round(domainDz / cellSizeM))),
  ];

  // 4. Compute analytical CFD & Fanger comfort metrics per space
  const terminalPatches = patches.filter((p) => p.role === "inlet" || p.role === "outlet");
  const spaces: CfdSpaceComfortMetrics[] = [];

  for (const cav of cavities) {
    const assignedTerminals: string[] = [];
    let supplyFlowRateM3s = 0;
    let totalInletAreaM2 = 0;

    for (const tp of terminalPatches) {
      const cx = 0.5 * (tp.aabb.min[0] + tp.aabb.max[0]);
      const cy = 0.5 * (tp.aabb.min[1] + tp.aabb.max[1]);
      const cz = 0.5 * (tp.aabb.min[2] + tp.aabb.max[2]);
      if (aabbContainsOrNearPoint(cav.aabb, [cx, cy, cz], 0.3)) {
        assignedTerminals.push(tp.name);
        if (tp.role === "inlet") {
          supplyFlowRateM3s += tp.flowRateM3s ?? 0;
          totalInletAreaM2 += tp.areaM2;
        }
      }
    }

    if (supplyFlowRateM3s <= 0) {
      // Fall back to design ventilation rate when no diffuser is located inside this cavity
      supplyFlowRateM3s = (cav.volumeM3 * defaultDesignAch) / 3600;
      totalInletAreaM2 = 0.12;
    }

    const ach = (3600 * supplyFlowRateM3s) / Math.max(cav.volumeM3, 1e-6);
    const jetVelocityMs = supplyFlowRateM3s / Math.max(totalInletAreaM2, 0.02);
    const roomCrossSectionM2 = Math.max(cav.floorAreaM2, 1.0);
    const roomMeanVelMs = Math.max(0.05, Math.min(0.45, supplyFlowRateM3s / roomCrossSectionM2 + 0.06));
    const characteristicVelocityMs = Math.min(jetVelocityMs, 5.0);
    const hydraulicDiamM = Math.sqrt((4 * totalInletAreaM2) / Math.PI);
    const reynoldsNumber = (characteristicVelocityMs * Math.max(hydraulicDiamM, 0.1)) / nu;

    const airTempC =
      getPropertyNumber(index, cav.id, "TargetTemperature") ??
      getPropertyNumber(index, cav.id, "SetpointTemperature") ??
      defaultAirTempC;
    const hasExternalBoundary = index.spaceBoundaries.some(
      (sb) => sb.spaceId === cav.id && sb.internalOrExternal.startsWith("EXTERNAL"),
    );
    const meanRadiantTempC = defaultMrtC ?? (hasExternalBoundary ? airTempC - 0.6 : airTempC - 0.1);

    const { pmv, ppd } = computeFangerPmvPpd({
      ta: airTempC,
      tr: meanRadiantTempC,
      vel: roomMeanVelMs,
      rh: rhPct,
      met,
      clo,
    });

    spaces.push({
      spaceId: cav.id,
      ...(cav.globalId !== undefined ? { globalId: cav.globalId } : {}),
      name: cav.name,
      aabb: cav.aabb,
      floorAreaM2: cav.floorAreaM2,
      volumeM3: cav.volumeM3,
      heightM: cav.heightM,
      assignedTerminals,
      supplyFlowRateM3s,
      ach,
      characteristicVelocityMs,
      reynoldsNumber,
      airTempC,
      meanRadiantTempC,
      relativeHumidityPct: rhPct,
      pmv,
      ppd,
      thermalComfortCategory: classifyComfortCategory(pmv),
    });
  }

  // 5. Build SU2 .cfg string
  const inletPatches = patches.filter((p) => p.role === "inlet");
  const outletPatches = patches.filter((p) => p.role === "outlet");
  const heatFluxPatches = patches.filter((p) => p.role === "window" || p.role === "door" || p.role === "wall");

  const inletEntries: string[] = [];
  if (inletPatches.length > 0) {
    for (const p of inletPatches) {
      const vel = p.velocityMs ?? defaultSupplyVel;
      inletEntries.push(`${p.markerName}, ${(supplyTempC + 273.15).toFixed(2)}, ${vel.toFixed(3)}, 0.0, 0.0, -1.0`);
    }
  } else {
    inletEntries.push(
      `inlet_supply, ${(supplyTempC + 273.15).toFixed(2)}, ${defaultSupplyVel.toFixed(3)}, 1.0, 0.0, 0.0`,
    );
  }

  const outletEntries: string[] = [];
  if (outletPatches.length > 0) {
    for (const p of outletPatches) {
      outletEntries.push(`${p.markerName}, 0.0`);
    }
  } else {
    // Provide pressure-outlet fallback for incompressible mass conservation
    outletEntries.push("outlet_return, 0.0");
  }

  const heatFluxEntries: string[] = [];
  if (heatFluxPatches.length > 0) {
    for (const p of heatFluxPatches) {
      const uVal = p.uValueWPerM2K ?? 0.3;
      const fluxWPerM2 = p.isExternal ? uVal * (outdoorTempC - defaultAirTempC) : 0.0;
      heatFluxEntries.push(`${p.markerName}, ${fluxWPerM2.toFixed(3)}`);
    }
  } else {
    heatFluxEntries.push("envelope_walls, 0.0");
  }

  const projectName = extractParamString(index.entitiesByType.get("IFCPROJECT")?.[0]?.args[2]) ?? "IFC_INDOOR_CFD";

  const su2Lines: string[] = [
    `% ModelScript SU2 Indoor CFD Configuration - ${projectName}`,
    "SOLVER= INC_RANS",
    "KIND_TURB_MODEL= SST",
    "MATH_PROBLEM= DIRECT",
    "INC_DENSITY_MODEL= CONSTANT",
    `INC_DENSITY_INIT= ${rho.toFixed(4)}`,
    "INC_VELOCITY_INIT= ( 0.05, 0.0, 0.0 )",
    `INC_TEMPERATURE_INIT= ${(defaultAirTempC + 273.15).toFixed(2)}`,
    "INC_ENERGY_EQUATION= YES",
    "VISCOSITY_MODEL= CONSTANT_VISCOSITY",
    `MU_CONSTANT= ${mu.toExponential(4)}`,
    `MARKER_INLET= ( ${inletEntries.join(", ")} )`,
    `MARKER_OUTLET= ( ${outletEntries.join(", ")} )`,
    `MARKER_HEATFLUX= ( ${heatFluxEntries.join(", ")} )`,
    "MESH_FILENAME= indoor_domain.su2",
    "MESH_FORMAT= SU2",
    "OUTPUT_FILES= (RESTART, PARAVIEW)",
    "ITER= 500",
  ];

  // 6. Build OpenFOAM blockMeshDict
  const [x0, y0, z0] = domainMin;
  const [x1, y1, z1] = domainMax;
  const [nx, ny, nz] = meshResolution;

  const openFoamLines: string[] = [
    "/*--------------------------------*- C++ -*----------------------------------*\\",
    "| =========                 |                                                 |",
    "| \\\\      /  F ield         | OpenFOAM: ModelScript IFC Indoor CFD Export     |",
    "|  \\\\    /   O peration     |                                                 |",
    "|   \\\\  /    A nd           |                                                 |",
    "|    \\\\/     M anipulation  |                                                 |",
    "\\*---------------------------------------------------------------------------*/",
    "FoamFile",
    "{",
    "    version     2.0;",
    "    format      ascii;",
    "    class       dictionary;",
    "    object      blockMeshDict;",
    "}",
    "// * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * //",
    "",
    "scale 1;",
    "",
    "vertices",
    "(",
    `    (${x0.toFixed(4)} ${y0.toFixed(4)} ${z0.toFixed(4)}) // 0`,
    `    (${x1.toFixed(4)} ${y0.toFixed(4)} ${z0.toFixed(4)}) // 1`,
    `    (${x1.toFixed(4)} ${y1.toFixed(4)} ${z0.toFixed(4)}) // 2`,
    `    (${x0.toFixed(4)} ${y1.toFixed(4)} ${z0.toFixed(4)}) // 3`,
    `    (${x0.toFixed(4)} ${y0.toFixed(4)} ${z1.toFixed(4)}) // 4`,
    `    (${x1.toFixed(4)} ${y0.toFixed(4)} ${z1.toFixed(4)}) // 5`,
    `    (${x1.toFixed(4)} ${y1.toFixed(4)} ${z1.toFixed(4)}) // 6`,
    `    (${x0.toFixed(4)} ${y1.toFixed(4)} ${z1.toFixed(4)}) // 7`,
    ");",
    "",
    "blocks",
    "(",
    `    hex (0 1 2 3 4 5 6 7) (${nx} ${ny} ${nz}) simpleGrading (1 1 1)`,
    ");",
    "",
    "edges",
    "(",
    ");",
    "",
    "boundary",
    "(",
    "    floor",
    "    {",
    "        type wall;",
    "        faces",
    "        (",
    "            (0 3 2 1)",
    "        );",
    "    }",
    "    ceiling",
    "    {",
    "        type wall;",
    "        faces",
    "        (",
    "            (4 5 6 7)",
    "        );",
    "    }",
    "    envelopeWalls",
    "    {",
    "        type wall;",
    "        faces",
    "        (",
    "            (0 1 5 4)",
    "            (1 2 6 5)",
    "            (2 3 7 6)",
    "            (3 0 4 7)",
    "        );",
    "    }",
    ");",
    "",
    `// Extracted IFC CFD boundary patches (${patches.length}):`,
    ...patches.map(
      (p) =>
        `//   ${p.markerName} [${p.role}] area=${p.areaM2.toFixed(3)}m2 bbox=[${p.aabb.min.map((v) => v.toFixed(2)).join(",")}..${p.aabb.max.map((v) => v.toFixed(2)).join(",")}]`,
    ),
    "// ************************************************************************* //",
  ];

  return {
    su2Config: `${su2Lines.join("\n")}\n`,
    openFoamBlockMeshDict: `${openFoamLines.join("\n")}\n`,
    domainAabb: { min: domainMin, max: domainMax },
    meshResolution,
    spaces,
    patches,
    inletCount: inletPatches.length,
    outletCount: outletPatches.length,
    openingPatchCount: patches.filter((p) => p.role === "window" || p.role === "door").length,
  };
}
