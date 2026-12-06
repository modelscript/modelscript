// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Direct Linear-Memory Thermal DAE Lowering.
 *
 * Lowers IFC4 spatial zones (`IFCSPACE`), space boundaries (`IFCRELSPACEBOUNDARY`),
 * building envelope thermal transmittances (`Pset_WallCommon`, `Pset_WindowCommon`),
 * and base quantities (`Qto_SpaceBaseQuantities`) directly into `@modelscript/runtime`'s
 * `DAEBuilder` struct-of-arrays arena with zero intermediate AST wrapper allocations.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  FLAG_VAR_STATE,
  StringInterner,
  VarAttrKind,
  Variability,
  VarType,
} from "@modelscript/runtime";
import type { IfcDocumentIndex, IfcEntityRecord, IfcParamValue, IfcSpaceBoundaryRecord } from "../types.js";

const DEFAULT_OUTDOOR_TEMP_K = 283.15; // 10 °C
const DEFAULT_ZONE_TEMP_K = 293.15; // 20 °C
const DEFAULT_AIR_CAPACITANCE_J_PER_M3_K = 1206.0; // rho=1.2 kg/m3 * cp=1005 J/(kg·K)
const DEFAULT_INTERNAL_GAIN_W_PER_M2 = 10.0; // W/m2 nominal occupancy + lighting + equipment

/** Per-zone thermal parameters and steady-state design flux metadata. */
export interface IfcThermalZoneSummary {
  spaceId: number;
  spaceName: string;
  stateVarName: string;
  varIndex: number;
  equationIndex: number;
  volumeM3: number;
  floorAreaM2: number;
  heightM: number;
  capacitanceJPerK: number;
  initialTempK: number;
  internalGainW: number;
  totalConductanceWPerK: number;
  estimatedDesignHeatFluxW: number;
  boundaryCount: number;
}

/** Result returned by {@link lowerIfcToThermalDae}. */
export interface IfcThermalDaeResult {
  dae: DAEBuilder;
  outdoorTempVarName: string;
  outdoorTempVarIndex: number;
  outdoorTempK: number;
  zones: IfcThermalZoneSummary[];
  zoneCount: number;
  equationCount: number;
  variableCount: number;
  totalDesignHeatFluxW: number;
}

/** Options configuring {@link lowerIfcToThermalDae}. */
export interface IfcThermalDaeOptions {
  outdoorTempK?: number;
  airCapacitanceJPerM3K?: number;
  internalGainWPerM2?: number;
  daeBuilder?: DAEBuilder;
}

interface SpaceGeometryInfo {
  entity: IfcEntityRecord;
  rawName: string;
  stateVarName: string;
  floorAreaM2: number;
  volumeM3: number;
  heightM: number;
  initialTempK: number;
}

interface ConductanceTerm {
  conductanceWPerK: number;
  targetVarName: string;
  targetInitTempK: number;
}

function sanitizeIdent(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+/, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function getStringArg(arg: IfcParamValue | undefined): string | undefined {
  if (!arg) return undefined;
  if (arg.kind === "string") return arg.value;
  if (arg.kind === "typed") return getStringArg(arg.value);
  return undefined;
}

function getNumberArg(arg: IfcParamValue | undefined): number | undefined {
  if (!arg) return undefined;
  if (arg.kind === "number" && Number.isFinite(arg.value)) return arg.value;
  if (arg.kind === "typed") return getNumberArg(arg.value);
  return undefined;
}

function getEntitiesByUpperType(index: IfcDocumentIndex, upperType: string): IfcEntityRecord[] {
  const direct = index.entitiesByType.get(upperType);
  if (direct && direct.length > 0) return direct;
  const matched: IfcEntityRecord[] = [];
  for (const entity of index.entities) {
    if (entity.type.toUpperCase() === upperType) {
      matched.push(entity);
    }
  }
  return matched;
}

function resolveModelTitle(index: IfcDocumentIndex): string {
  const buildings = getEntitiesByUpperType(index, "IFCBUILDING");
  const bName = buildings[0] ? getStringArg(buildings[0].args[2]) : undefined;
  if (bName) return sanitizeIdent(bName, "IFC_Thermal_Model");
  const projects = getEntitiesByUpperType(index, "IFCPROJECT");
  const pName = projects[0] ? getStringArg(projects[0].args[2]) : undefined;
  if (pName) return sanitizeIdent(pName, "IFC_Thermal_Model");
  return "IFC_Thermal_Model";
}

function extractSpaceGeometry(
  index: IfcDocumentIndex,
  entity: IfcEntityRecord,
): {
  floorAreaM2: number;
  volumeM3: number;
  heightM: number;
} {
  const qsets = index.quantitiesByElementId.get(entity.id) ?? [];
  let floorAreaM2 = 0;
  let volumeM3 = 0;
  let heightM = 0;

  const areaScale = index.units.areaToSqMeter > 0 ? index.units.areaToSqMeter : 1.0;
  const volScale = index.units.volumeToCubicMeter > 0 ? index.units.volumeToCubicMeter : 1.0;
  const lenScale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1.0;

  for (const qset of qsets) {
    for (const [key, q] of Object.entries(qset.quantities)) {
      if (!Number.isFinite(q.value) || q.value <= 0) continue;
      const lower = key.toLowerCase();
      if (q.kind === "area" || lower.includes("area")) {
        if (floorAreaM2 <= 0 || lower.includes("netfloor") || lower.includes("grossfloor")) {
          floorAreaM2 = q.value * areaScale;
        }
      } else if (q.kind === "volume" || lower.includes("volume")) {
        if (volumeM3 <= 0 || lower.includes("grossvolume") || lower.includes("netvolume")) {
          volumeM3 = q.value * volScale;
        }
      } else if (q.kind === "length" || lower.includes("height")) {
        if (heightM <= 0 || lower.includes("height")) {
          heightM = q.value * lenScale;
        }
      }
    }
  }

  if (heightM <= 0) heightM = 3.0;
  if (floorAreaM2 <= 0) {
    floorAreaM2 = volumeM3 > 0 ? volumeM3 / heightM : 25.0;
  }
  if (volumeM3 <= 0) {
    volumeM3 = floorAreaM2 * heightM;
  }

  return { floorAreaM2, volumeM3, heightM };
}

function extractTargetTempK(index: IfcDocumentIndex, spaceId: number): number {
  const psets = index.propertySetsByElementId.get(spaceId) ?? [];
  for (const pset of psets) {
    for (const [key, prop] of Object.entries(pset.properties)) {
      const lower = key.toLowerCase();
      if (
        lower === "targettemperature" ||
        lower === "heatingsetpoint" ||
        lower === "coolingsetpoint" ||
        lower === "designtemperature" ||
        lower === "setpointtemperature"
      ) {
        if (typeof prop.value === "number" && Number.isFinite(prop.value)) {
          // IFC thermal properties are commonly authored in °C (< 150) or K (>= 150).
          return prop.value < 150 ? prop.value + 273.15 : prop.value;
        }
      }
    }
  }
  return DEFAULT_ZONE_TEMP_K;
}

function extractBoundaryUValue(
  index: IfcDocumentIndex,
  boundary: IfcSpaceBoundaryRecord,
  relatedEntity: IfcEntityRecord | undefined,
): number {
  if (boundary.relatedElementId !== undefined) {
    const psets = index.propertySetsByElementId.get(boundary.relatedElementId) ?? [];
    for (const pset of psets) {
      for (const [key, prop] of Object.entries(pset.properties)) {
        const lower = key.toLowerCase();
        if (
          (lower === "thermaltransmittance" || lower === "uvalue" || lower === "u_value") &&
          typeof prop.value === "number" &&
          Number.isFinite(prop.value) &&
          prop.value > 0
        ) {
          return prop.value;
        }
      }
    }
  }

  if (boundary.physicalOrVirtual === "VIRTUAL") return 3.5;

  const upperType = relatedEntity?.type.toUpperCase() ?? "";
  if (upperType.includes("WINDOW") || upperType.includes("CURTAINWALL")) return 1.8;
  if (upperType.includes("DOOR")) return 2.2;
  if (upperType.includes("SLAB") || upperType.includes("ROOF")) return 0.3;
  if (upperType.includes("WALL")) {
    return boundary.internalOrExternal === "INTERNAL" ? 1.4 : 0.35;
  }
  return 0.5;
}

function extractBoundaryAreaM2(
  index: IfcDocumentIndex,
  boundary: IfcSpaceBoundaryRecord,
  relatedEntity: IfcEntityRecord | undefined,
  spaceGeom: SpaceGeometryInfo,
): number {
  if (boundary.areaM2 !== undefined && Number.isFinite(boundary.areaM2) && boundary.areaM2 > 0) {
    return boundary.areaM2;
  }

  const areaScale = index.units.areaToSqMeter > 0 ? index.units.areaToSqMeter : 1.0;
  const lenScale = index.units.lengthToMeter > 0 ? index.units.lengthToMeter : 1.0;

  if (boundary.relatedElementId !== undefined) {
    const qsets = index.quantitiesByElementId.get(boundary.relatedElementId) ?? [];
    for (const qset of qsets) {
      for (const [key, q] of Object.entries(qset.quantities)) {
        if (!Number.isFinite(q.value) || q.value <= 0) continue;
        const lower = key.toLowerCase();
        if (q.kind === "area" || lower.includes("area")) {
          return q.value * areaScale;
        }
      }
    }
  }

  const upperType = relatedEntity?.type.toUpperCase() ?? "";
  if (relatedEntity && (upperType === "IFCWINDOW" || upperType === "IFCDOOR")) {
    const h = getNumberArg(relatedEntity.args[8]);
    const w = getNumberArg(relatedEntity.args[9]);
    if (h !== undefined && w !== undefined && h > 0 && w > 0) {
      return h * lenScale * (w * lenScale);
    }
    return upperType === "IFCWINDOW" ? 3.0 : 2.0;
  }

  if (upperType.includes("SLAB") || upperType.includes("ROOF")) {
    return spaceGeom.floorAreaM2;
  }
  if (upperType.includes("WALL")) {
    return Math.sqrt(spaceGeom.floorAreaM2) * spaceGeom.heightM;
  }
  return 12.0;
}

/**
 * Lowers an indexed IFC4 BIM document directly into a `DAEBuilder` thermal network arena.
 *
 * For each `IFCSPACE`, allocates a continuous temperature state `T_<spaceName>` (K)
 * and a dynamic heat-balance equation:
 * `C_i * der(T_i) = sum_{boundaries j} (U_ij * A_ij * (T_j - T_i)) + Q_internal_i`.
 */
export function lowerIfcToThermalDae(index: IfcDocumentIndex, options?: IfcThermalDaeOptions): IfcThermalDaeResult {
  const outdoorTempK = options?.outdoorTempK ?? DEFAULT_OUTDOOR_TEMP_K;
  const airCapJPerM3K = options?.airCapacitanceJPerM3K ?? DEFAULT_AIR_CAPACITANCE_J_PER_M3_K;
  const internalGainWPerM2 = options?.internalGainWPerM2 ?? DEFAULT_INTERNAL_GAIN_W_PER_M2;

  const modelTitle = resolveModelTitle(index);
  const dae = options?.daeBuilder ?? new DAEBuilder(new StringInterner(), modelTitle);

  // 1. Outdoor ambient temperature parameter (K)
  const outdoorTempVarName = "T_outdoor";
  let outdoorTempVarIndex = dae.lookupVariable(outdoorTempVarName);
  if (outdoorTempVarIndex < 0) {
    outdoorTempVarIndex = dae.addVariable(
      outdoorTempVarName,
      VarType.Real,
      Variability.Parameter,
      Causality.Input,
      outdoorTempK,
    );
    const outLit = dae.addRealLiteral(outdoorTempK);
    dae.setVarExpression(outdoorTempVarIndex, outLit);
    dae.setVarAttrExpr(outdoorTempVarIndex, VarAttrKind.Unit, dae.addStringLiteral("K"));
  }

  // 2. Collect all IFCSPACE entities and assign unique state variable names
  const spaceEntities = getEntitiesByUpperType(index, "IFCSPACE");
  const usedVarNames = new Set<string>([outdoorTempVarName]);
  const spaceInfoById = new Map<number, SpaceGeometryInfo>();
  const orderedSpaces: SpaceGeometryInfo[] = [];

  for (const entity of spaceEntities) {
    const rawName = getStringArg(entity.args[2]) ?? getStringArg(entity.args[7]) ?? `Space_${entity.id}`;
    let stateVarName = `T_${sanitizeIdent(rawName, `Space_${entity.id}`)}`;
    if (usedVarNames.has(stateVarName)) {
      stateVarName = `${stateVarName}_${entity.id}`;
    }
    usedVarNames.add(stateVarName);

    const geom = extractSpaceGeometry(index, entity);
    const initialTempK = extractTargetTempK(index, entity.id);
    const info: SpaceGeometryInfo = {
      entity,
      rawName,
      stateVarName,
      floorAreaM2: geom.floorAreaM2,
      volumeM3: geom.volumeM3,
      heightM: geom.heightM,
      initialTempK,
    };
    spaceInfoById.set(entity.id, info);
    orderedSpaces.push(info);
  }

  // 3. Allocate continuous temperature state variables for every IFCSPACE before building equations
  const varIndexBySpaceId = new Map<number, number>();
  for (const space of orderedSpaces) {
    const varIdx = dae.addVariable(
      space.stateVarName,
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      space.initialTempK,
      FLAG_VAR_STATE,
    );
    dae.setVarAttrExpr(varIdx, VarAttrKind.Start, dae.addRealLiteral(space.initialTempK));
    dae.setVarAttrExpr(varIdx, VarAttrKind.Unit, dae.addStringLiteral("K"));
    varIndexBySpaceId.set(space.entity.id, varIdx);
  }

  // 4. Index space boundaries by spaceId and by relatedElementId for inter-zone coupling
  const boundariesBySpaceId = new Map<number, IfcSpaceBoundaryRecord[]>();
  const spacesByElementId = new Map<number, number[]>();

  for (const bnd of index.spaceBoundaries) {
    let spaceBnds = boundariesBySpaceId.get(bnd.spaceId);
    if (!spaceBnds) {
      spaceBnds = [];
      boundariesBySpaceId.set(bnd.spaceId, spaceBnds);
    }
    spaceBnds.push(bnd);

    if (bnd.relatedElementId !== undefined) {
      let linkedSpaces = spacesByElementId.get(bnd.relatedElementId);
      if (!linkedSpaces) {
        linkedSpaces = [];
        spacesByElementId.set(bnd.relatedElementId, linkedSpaces);
      }
      if (!linkedSpaces.includes(bnd.spaceId)) {
        linkedSpaces.push(bnd.spaceId);
      }
    }
  }

  // 5. Emit one energy-balance differential equation per IFCSPACE directly into DAEBuilder
  const zones: IfcThermalZoneSummary[] = [];
  let totalDesignHeatFluxW = 0;

  for (const space of orderedSpaces) {
    const spaceId = space.entity.id;
    const varIdx = varIndexBySpaceId.get(spaceId)!;
    const capacitanceJPerK = Math.max(1.0, space.volumeM3 * airCapJPerM3K);
    const internalGainW = space.floorAreaM2 * internalGainWPerM2;
    const spaceBoundaries = boundariesBySpaceId.get(spaceId) ?? [];

    const terms: ConductanceTerm[] = [];
    let totalConductanceWPerK = 0;

    for (const bnd of spaceBoundaries) {
      const relatedEntity =
        bnd.relatedElementId !== undefined ? index.entitiesById.get(bnd.relatedElementId) : undefined;
      const uVal = extractBoundaryUValue(index, bnd, relatedEntity);
      const areaM2 = extractBoundaryAreaM2(index, bnd, relatedEntity, space);
      const conductance = uVal * areaM2;
      if (!Number.isFinite(conductance) || conductance <= 0) continue;

      if (bnd.internalOrExternal === "INTERNAL" && bnd.relatedElementId !== undefined) {
        const linked = spacesByElementId.get(bnd.relatedElementId) ?? [];
        const adjacentIds = linked.filter((id) => id !== spaceId && spaceInfoById.has(id));
        if (adjacentIds.length > 0) {
          const share = conductance / adjacentIds.length;
          for (const adjId of adjacentIds) {
            const adjSpace = spaceInfoById.get(adjId)!;
            terms.push({
              conductanceWPerK: share,
              targetVarName: adjSpace.stateVarName,
              targetInitTempK: adjSpace.initialTempK,
            });
            totalConductanceWPerK += share;
          }
        }
        // Uncoupled INTERNAL boundaries have zero temperature gradient (adiabatic symmetry).
        continue;
      }

      terms.push({
        conductanceWPerK: conductance,
        targetVarName: outdoorTempVarName,
        targetInitTempK: outdoorTempK,
      });
      totalConductanceWPerK += conductance;
    }

    // LHS: C_i * der(T_i)
    const cLit = dae.addRealLiteral(capacitanceJPerK);
    const selfNameLhs = dae.addNameExpr(space.stateVarName);
    const derExpr = dae.addDerExpr(selfNameLhs);
    const lhsExpr = dae.addBinaryExpr(BinOp.Mul, cLit, derExpr);

    // RHS: sum_{j}(U_ij * A_ij * (T_j - T_i)) + Q_internal_i
    let rhsExpr = -1;
    let boundaryFluxW = 0;

    for (const term of terms) {
      const gLit = dae.addRealLiteral(term.conductanceWPerK);
      const targetName = dae.addNameExpr(term.targetVarName);
      const selfName = dae.addNameExpr(space.stateVarName);
      const deltaT = dae.addBinaryExpr(BinOp.Sub, targetName, selfName);
      const termExpr = dae.addBinaryExpr(BinOp.Mul, gLit, deltaT);

      rhsExpr = rhsExpr < 0 ? termExpr : dae.addBinaryExpr(BinOp.Add, rhsExpr, termExpr);
      boundaryFluxW += term.conductanceWPerK * (term.targetInitTempK - space.initialTempK);
    }

    const qIntLit = dae.addRealLiteral(internalGainW);
    rhsExpr = rhsExpr < 0 ? qIntLit : dae.addBinaryExpr(BinOp.Add, rhsExpr, qIntLit);

    const eqIdx = dae.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
    dae.setEqDescription(eqIdx, `Thermal energy balance for IFCSPACE ${space.rawName} (#${spaceId})`);

    const estimatedDesignHeatFluxW = boundaryFluxW + internalGainW;
    totalDesignHeatFluxW += estimatedDesignHeatFluxW;

    zones.push({
      spaceId,
      spaceName: space.rawName,
      stateVarName: space.stateVarName,
      varIndex: varIdx,
      equationIndex: eqIdx,
      volumeM3: space.volumeM3,
      floorAreaM2: space.floorAreaM2,
      heightM: space.heightM,
      capacitanceJPerK,
      initialTempK: space.initialTempK,
      internalGainW,
      totalConductanceWPerK,
      estimatedDesignHeatFluxW,
      boundaryCount: spaceBoundaries.length,
    });
  }

  return {
    dae,
    outdoorTempVarName,
    outdoorTempVarIndex,
    outdoorTempK,
    zones,
    zoneCount: zones.length,
    equationCount: dae.getEqCount(),
    variableCount: dae.getVarCount(),
    totalDesignHeatFluxW,
  };
}
