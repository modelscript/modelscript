// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  analyzeIfc4dSchedule,
  applyIfcPlacementTransform,
  clashesToDiagnostics,
  compileIfcDocument,
  computeIfc5dCostTakeoff,
  computeIfc6dWholeLifeCarbon,
  detectIfcClashes,
  diffIfcModels,
  evaluateExpressWhereRules,
  exportFindingsToBcf,
  exportIfcToCalculixFea,
  exportIfcToIfc5Usd,
  exportIfcToIfcJson,
  exportIfcToIfcXml,
  exportIfcToIndoorCfd,
  exportIfcToZip,
  extractCampusUtilityNetworks,
  generateIdsAuditReport,
  importIfc5UsdToIfc4Spf,
  importIfcJsonToSpf,
  importIfcXmlToSpf,
  importIfcZipToSpf,
  indexIfcDocument,
  lintIfcContent,
  lowerIfcToThermalDae,
  repairIfcModel,
  resizeIfcElement,
  updateIfcPropertyValue,
  validateIfcAgainstIds,
  verifyIfcBuildingCodes,
  type CodeRulePack,
  type CodeThresholds,
  type Ifc4dScheduleReport,
  type Ifc5dCostReport,
  type Ifc6dCarbonReport,
  type IfcAutoRepairResult,
  type IfcClashReportItem,
  type IfcDiagnostic,
  type IfcDocumentIndex,
  type IfcEntityRecord,
  type IfcHeaderMetadata,
  type IfcSemanticDiffReport,
  type IfcSpatialNode,
  type IfcThermalZoneSummary,
  type IfcUnitScale,
  type IfcVerificationWitness,
} from "@modelscript/ifc";
import { printArenaDAE } from "@modelscript/runtime";
import fs from "node:fs";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, jsonToolResult, resolveSourceOrWorkspaceFile, resolveWorkspacePath } from "./shared.js";

/** Input arguments for {@link handleIfcInspectModel}. */
export interface IfcInspectModelArgs {
  source: string;
  includePsets?: boolean | undefined;
}

/** Summarized `IFCBUILDINGSTOREY` metadata returned by `ifc_inspect_model`. */
export interface IfcStoreySummary {
  id: number;
  globalId?: string | undefined;
  name: string;
  elevationM?: number | undefined;
  containedElementCount: number;
  spaceIds: number[];
}

/** Summarized element property set returned by `ifc_inspect_model`. */
export interface IfcElementPsetSummary {
  elementId: number;
  ifcType: string;
  name: string;
  propertySets: Array<{
    id: number;
    name: string;
    properties: Record<string, string | number | boolean | null>;
  }>;
}

/** Summarized element quantity set returned by `ifc_inspect_model`. */
export interface IfcElementQtoSummary {
  elementId: number;
  ifcType: string;
  name: string;
  quantitySets: Array<{
    id: number;
    name: string;
    quantities: Record<string, { kind: string; value: number; unit?: string | undefined }>;
  }>;
}

/** Result payload returned by {@link handleIfcInspectModel}. */
export interface IfcInspectModelResult {
  schema: string;
  header: IfcHeaderMetadata;
  totalEntities: number;
  units: IfcUnitScale;
  spatialTree: IfcSpatialNode[];
  storeys: IfcStoreySummary[];
  entityCountsByType: Record<string, number>;
  spaceCount: number;
  spaceBoundaryCount: number;
  portConnectionCount: number;
  propertySets: {
    elementsWithPsets: number;
    psetCount: number;
    byElement?: IfcElementPsetSummary[] | undefined;
  };
  quantitySets: {
    elementsWithQtos: number;
    qtoCount: number;
    byElement?: IfcElementQtoSummary[] | undefined;
  };
}

/** Input arguments for {@link handleIfcLintAndIds}. */
export interface IfcLintAndIdsArgs {
  source: string;
  idsSource?: string | undefined;
}

/** Result payload returned by {@link handleIfcLintAndIds}. */
export interface IfcLintAndIdsResult {
  schema: string;
  entityCount: number;
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  lintCount: number;
  idsCount: number;
  diagnostics: IfcDiagnostic[];
  lintDiagnostics: IfcDiagnostic[];
  idsDiagnostics: IfcDiagnostic[];
}

/** Input arguments for {@link handleIfcDetectClashes}. */
export interface IfcDetectClashesArgs {
  source: string;
  minClearanceM?: number | undefined;
  ignoreTypes?: string[] | undefined;
  enableTriangleNarrowPhase?: boolean | undefined;
}

/** Result payload returned by {@link handleIfcDetectClashes}. */
export interface IfcDetectClashesResult {
  schema: string;
  compiledMeshCount: number;
  minClearanceM: number;
  passed: boolean;
  clashCount: number;
  hardClashCount: number;
  softClearanceCount: number;
  clashes: IfcClashReportItem[];
  diagnostics: IfcDiagnostic[];
}

/** Input arguments for {@link handleIfcVerifyBuildingCodes}. */
export interface IfcVerifyBuildingCodesArgs {
  source: string;
  rules?: CodeRulePack[] | undefined;
  thresholds?: CodeThresholds | undefined;
  useZ3?: boolean | undefined;
  includeSmtLib?: boolean | undefined;
}

/** Result payload returned by {@link handleIfcVerifyBuildingCodes}. */
export interface IfcVerifyBuildingCodesResult {
  schema: string;
  allPassed: boolean;
  passedCount: number;
  failedCount: number;
  witnesses: IfcVerificationWitness[];
}

/** Input arguments for {@link handleIfcLowerThermalDae}. */
export interface IfcLowerThermalDaeArgs {
  source: string;
  outdoorTempK?: number | undefined;
  airCapacitanceJPerM3K?: number | undefined;
  internalGainWPerM2?: number | undefined;
  includeDaeText?: boolean | undefined;
}

/** Result payload returned by {@link handleIfcLowerThermalDae}. */
export interface IfcLowerThermalDaeResult {
  schema: string;
  outdoorTempVarName: string;
  outdoorTempVarIndex: number;
  outdoorTempK: number;
  zoneCount: number;
  variableCount: number;
  equationCount: number;
  totalDesignHeatFluxW: number;
  zones: IfcThermalZoneSummary[];
  equations: string[];
  daeText?: string | undefined;
}

function getEntityName(ent: IfcEntityRecord | undefined, fallbackId: number): string {
  if (!ent) return `#${fallbackId}`;
  const arg2 = ent.args[2];
  if (arg2?.kind === "string" && arg2.value.trim().length > 0) {
    return arg2.value;
  }
  return `#${fallbackId}`;
}

/**
 * Resolves either inline IFC/IDS text or a workspace-relative `.ifc`/`.ids`/`.xml` file path.
 * Throws a descriptive error when an explicit file path does not exist inside the workspace.
 */
function resolveIfcOrIdsSource(source: string): string {
  if (!source || source.trim() === "") {
    throw new Error("Input 'source' must be a non-empty IFC/IDS string or workspace file path.");
  }
  return resolveSourceOrWorkspaceFile(source, {
    trimPath: true,
    isInline: (trimmed) => trimmed.includes("ISO-10303-21") || trimmed.startsWith("#"),
    requireFileFor: /\.(ifc|ids|xml)$/i,
  });
}

function collectStoreySummaries(index: IfcDocumentIndex): IfcStoreySummary[] {
  const summaries: IfcStoreySummary[] = [];

  const visit = (nodes: IfcSpatialNode[]): void => {
    for (const node of nodes) {
      if (node.ifcType.toUpperCase() === "IFCBUILDINGSTOREY") {
        const spaceIds = node.children
          .filter((child) => child.ifcType.toUpperCase() === "IFCSPACE")
          .map((child) => child.id);
        summaries.push({
          id: node.id,
          ...(node.globalId !== undefined ? { globalId: node.globalId } : {}),
          name: node.name,
          ...(node.elevationM !== undefined ? { elevationM: node.elevationM } : {}),
          containedElementCount: node.containedElementIds.length,
          spaceIds,
        });
      }
      visit(node.children);
    }
  };

  visit(index.spatialTree);
  return summaries;
}

function buildElementCounts(index: IfcDocumentIndex): Record<string, number> {
  const counts: Record<string, number> = {};
  const sortedTypes = Array.from(index.entitiesByType.keys()).sort();
  for (const ifcType of sortedTypes) {
    const list = index.entitiesByType.get(ifcType);
    if (list && list.length > 0) {
      counts[ifcType] = list.length;
    }
  }
  return counts;
}

function summarizePropertySets(
  index: IfcDocumentIndex,
  includeDetails: boolean,
): IfcInspectModelResult["propertySets"] {
  let psetCount = 0;
  const byElement: IfcElementPsetSummary[] = [];

  const sortedIds = Array.from(index.propertySetsByElementId.keys()).sort((a, b) => a - b);
  for (const elementId of sortedIds) {
    const psets = index.propertySetsByElementId.get(elementId) ?? [];
    psetCount += psets.length;
    if (!includeDetails) continue;

    const ent = index.entitiesById.get(elementId);
    byElement.push({
      elementId,
      ifcType: ent?.type ?? "UNKNOWN",
      name: getEntityName(ent, elementId),
      propertySets: psets.map((ps) => {
        const props: Record<string, string | number | boolean | null> = {};
        for (const [key, prop] of Object.entries(ps.properties)) {
          props[key] = prop.value;
        }
        return {
          id: ps.id,
          name: ps.name,
          properties: props,
        };
      }),
    });
  }

  return {
    elementsWithPsets: sortedIds.length,
    psetCount,
    ...(includeDetails ? { byElement } : {}),
  };
}

function summarizeQuantitySets(
  index: IfcDocumentIndex,
  includeDetails: boolean,
): IfcInspectModelResult["quantitySets"] {
  let qtoCount = 0;
  const byElement: IfcElementQtoSummary[] = [];

  const sortedIds = Array.from(index.quantitiesByElementId.keys()).sort((a, b) => a - b);
  for (const elementId of sortedIds) {
    const qsets = index.quantitiesByElementId.get(elementId) ?? [];
    qtoCount += qsets.length;
    if (!includeDetails) continue;

    const ent = index.entitiesById.get(elementId);
    byElement.push({
      elementId,
      ifcType: ent?.type ?? "UNKNOWN",
      name: getEntityName(ent, elementId),
      quantitySets: qsets.map((qs) => {
        const quantities: Record<string, { kind: string; value: number; unit?: string | undefined }> = {};
        for (const [key, q] of Object.entries(qs.quantities)) {
          quantities[key] = {
            kind: q.kind,
            value: q.value,
            ...(q.unit !== undefined ? { unit: q.unit } : {}),
          };
        }
        return {
          id: qs.id,
          name: qs.name,
          quantities,
        };
      }),
    });
  }

  return {
    elementsWithQtos: sortedIds.length,
    qtoCount,
    ...(includeDetails ? { byElement } : {}),
  };
}

function extractEquationsFromDaeText(daeText: string): string[] {
  const lines = daeText.split("\n");
  const equations: string[] = [];
  let inEquationSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!inEquationSection) {
      if (trimmed === "equation") {
        inEquationSection = true;
      }
      continue;
    }
    if (trimmed.startsWith("end ") || trimmed === "algorithm" || trimmed === "initial equation") {
      break;
    }
    if (trimmed.length > 0 && !trimmed.startsWith("//")) {
      equations.push(trimmed);
    }
  }
  return equations;
}

/**
 * Direct handler for `ifc_inspect_model`.
 * Parses and indexes an IFC STEP-21 model, returning spatial tree, storeys,
 * entity counts, property sets, quantity sets, and unit scales.
 */
export async function handleIfcInspectModel(args: IfcInspectModelArgs): Promise<IfcInspectModelResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const includeDetails = args.includePsets ?? true;

  return {
    schema: index.schema,
    header: index.header,
    totalEntities: index.entities.length,
    units: index.units,
    spatialTree: index.spatialTree,
    storeys: collectStoreySummaries(index),
    entityCountsByType: buildElementCounts(index),
    spaceCount: (index.entitiesByType.get("IFCSPACE") ?? []).length,
    spaceBoundaryCount: index.spaceBoundaries.length,
    portConnectionCount: index.portConnections.length,
    propertySets: summarizePropertySets(index, includeDetails),
    quantitySets: summarizeQuantitySets(index, includeDetails),
  };
}

/**
 * Direct handler for `ifc_lint_and_ids`.
 * Runs IFC schema/semantic linting (`lintIfcContent`) and optional buildingSMART IDS validation (`validateIfcAgainstIds`).
 */
export async function handleIfcLintAndIds(args: IfcLintAndIdsArgs): Promise<IfcLintAndIdsResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const lintDiagnostics = lintIfcContent(content, index);
  const idsDiagnostics = args.idsSource ? validateIfcAgainstIds(index, resolveIfcOrIdsSource(args.idsSource)) : [];
  const diagnostics = [...lintDiagnostics, ...idsDiagnostics];

  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const diag of diagnostics) {
    if (diag.severity === "error") errorCount++;
    else if (diag.severity === "warning") warningCount++;
    else infoCount++;
  }

  return {
    schema: index.schema,
    entityCount: index.entities.length,
    passed: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    lintCount: lintDiagnostics.length,
    idsCount: idsDiagnostics.length,
    diagnostics,
    lintDiagnostics,
    idsDiagnostics,
  };
}

/**
 * Direct handler for `ifc_detect_clashes`.
 * Compiles physical IFC elements to 3D meshes and runs BVH + triangle-level clash & clearance detection.
 */
export async function handleIfcDetectClashes(args: IfcDetectClashesArgs): Promise<IfcDetectClashesResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const meshes = compileIfcDocument(index);
  const minClearanceM = args.minClearanceM ?? 0;
  const clashes = detectIfcClashes(meshes, {
    minClearanceM,
    ignoreTypes: args.ignoreTypes,
    index,
    enableTriangleNarrowPhase: args.enableTriangleNarrowPhase,
  });
  const diagnostics = clashesToDiagnostics(clashes, index);

  let hardClashCount = 0;
  let softClearanceCount = 0;
  for (const clash of clashes) {
    if (clash.kind === "hard-clash") hardClashCount++;
    else softClearanceCount++;
  }

  return {
    schema: index.schema,
    compiledMeshCount: meshes.length,
    minClearanceM,
    passed: clashes.length === 0,
    clashCount: clashes.length,
    hardClashCount,
    softClearanceCount,
    clashes,
    diagnostics,
  };
}

/**
 * Direct handler for `ifc_verify_building_codes`.
 * Verifies egress, fire compartmentation, thermal envelope, and headroom clearance via SMT-LIB 2 / Z3.
 */
export async function handleIfcVerifyBuildingCodes(
  args: IfcVerifyBuildingCodesArgs,
): Promise<IfcVerifyBuildingCodesResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const rawWitnesses = await verifyIfcBuildingCodes(index, {
    rules: args.rules,
    thresholds: args.thresholds,
    useZ3: args.useZ3,
  });

  const includeSmtLib = args.includeSmtLib ?? false;
  const witnesses: IfcVerificationWitness[] = rawWitnesses.map((w) => {
    if (includeSmtLib) return w;
    const { smtLib: _omitted, ...rest } = w;
    return rest;
  });

  const passedCount = witnesses.filter((w) => w.passed).length;
  return {
    schema: index.schema,
    allPassed: passedCount === witnesses.length,
    passedCount,
    failedCount: witnesses.length - passedCount,
    witnesses,
  };
}

/**
 * Direct handler for `ifc_lower_thermal_dae`.
 * Lowers IFC spaces, space boundaries, and envelope U-values directly into a `DAEBuilder` thermal network.
 */
export async function handleIfcLowerThermalDae(args: IfcLowerThermalDaeArgs): Promise<IfcLowerThermalDaeResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const lowered = lowerIfcToThermalDae(index, {
    ...(args.outdoorTempK !== undefined ? { outdoorTempK: args.outdoorTempK } : {}),
    ...(args.airCapacitanceJPerM3K !== undefined ? { airCapacitanceJPerM3K: args.airCapacitanceJPerM3K } : {}),
    ...(args.internalGainWPerM2 !== undefined ? { internalGainWPerM2: args.internalGainWPerM2 } : {}),
  });

  const daeText = printArenaDAE(lowered.dae);
  const equations = extractEquationsFromDaeText(daeText);
  const includeDaeText = args.includeDaeText ?? true;

  return {
    schema: index.schema,
    outdoorTempVarName: lowered.outdoorTempVarName,
    outdoorTempVarIndex: lowered.outdoorTempVarIndex,
    outdoorTempK: lowered.outdoorTempK,
    zoneCount: lowered.zoneCount,
    variableCount: lowered.variableCount,
    equationCount: lowered.equationCount,
    totalDesignHeatFluxW: lowered.totalDesignHeatFluxW,
    zones: lowered.zones,
    equations,
    ...(includeDaeText ? { daeText } : {}),
  };
}

const codeThresholdsSchema = z
  .object({
    minDoorWidthM: z.number().positive().optional().describe("Minimum ADA door clear width in meters (default: 0.813)"),
    minCorridorWidthM: z
      .number()
      .positive()
      .optional()
      .describe("Minimum corridor clear width in meters (default: 1.118)"),
    maxEgressDistanceM: z
      .number()
      .positive()
      .optional()
      .describe("Maximum egress travel distance in meters (default: 60.0)"),
    minFireRatingHours: z
      .number()
      .nonnegative()
      .optional()
      .describe("Minimum fire rating in hours for fire-compartment boundaries (default: 1.0)"),
    maxWwr: z.number().positive().max(1).optional().describe("Maximum Window-to-Wall Ratio (default: 0.40)"),
    maxWindowU: z
      .number()
      .positive()
      .optional()
      .describe("Maximum external window thermal transmittance U-value in W/m2K (default: 2.2)"),
    maxWallU: z
      .number()
      .positive()
      .optional()
      .describe("Maximum external wall thermal transmittance U-value in W/m2K (default: 0.45)"),
    minClearHeightM: z
      .number()
      .positive()
      .optional()
      .describe("Minimum clear headroom height in meters (default: 2.10)"),
  })
  .optional()
  .describe("Optional building-code threshold overrides");

/**
 * Registers Building Information Modeling (IFC4 / STEP-21 / IDS / SMT Building Code / Thermal DAE) MCP tools.
 */
export function registerIfcTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "ifc_inspect_model",
    "Parses and indexes an IFC4 / STEP-21 BIM file or source string, returning the spatial hierarchy tree, storeys, entity counts by type, property sets, base quantities, and unit scales.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      includePsets: z
        .boolean()
        .optional()
        .describe("Include per-element property sets and base quantity sets in output (default: true)"),
    },
    withSandbox("ifc_inspect_model", async (args) => {
      try {
        const result = await handleIfcInspectModel(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_inspect_model error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_lint_and_ids",
    "Runs IFC STEP-21 schema/semantic linting (syntax, GUID uniqueness, dangling references, orphaned elements, space boundaries, fire/thermal properties) and optional buildingSMART IDS XML conformance validation.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      idsSource: z
        .string()
        .optional()
        .describe("Optional buildingSMART IDS XML contents or workspace-relative .ids/.xml file path"),
    },
    withSandbox("ifc_lint_and_ids", async (args) => {
      try {
        const result = await handleIfcLintAndIds(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_lint_and_ids error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_detect_clashes",
    "Compiles IFC building and MEP elements to 3D world-space triangle meshes and detects hard geometric intersections and soft clearance violations using BVH broad-phase and triangle narrow-phase.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      minClearanceM: z
        .number()
        .min(0)
        .optional()
        .describe(
          "Minimum required clearance in meters (0 = hard clashes only; > 0 also flags soft-clearance violations)",
        ),
      ignoreTypes: z
        .array(z.string())
        .optional()
        .describe("Additional IFC entity types to exclude from clash detection"),
      enableTriangleNarrowPhase: z
        .boolean()
        .optional()
        .describe("Run exact triangle-level narrow phase intersection checks (default: true)"),
    },
    withSandbox("ifc_detect_clashes", async (args) => {
      try {
        const result = await handleIfcDetectClashes(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_detect_clashes error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_verify_building_codes",
    "Formally verifies an IFC BIM model against ADA/IBC egress, fire compartmentation, thermal envelope (ASHRAE/IECC), and headroom clearance rules using QF_LRA SMT-LIB 2 / Z3.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      rules: z
        .array(z.enum(["egress", "fire", "envelope", "clearance"]))
        .optional()
        .describe("Optional subset of building-code rule packs to verify (default: all four)"),
      thresholds: codeThresholdsSchema,
      useZ3: z
        .boolean()
        .optional()
        .describe(
          "Invoke external Z3 solver when available (falls back to deterministic linear evaluator when false or absent)",
        ),
      includeSmtLib: z
        .boolean()
        .optional()
        .describe("Include emitted QF_LRA SMT-LIB 2 verification scripts in each witness (default: false)"),
    },
    withSandbox("ifc_verify_building_codes", async (args) => {
      try {
        const result = await handleIfcVerifyBuildingCodes(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_verify_building_codes error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_lower_thermal_dae",
    "Lowers IFC4 spaces, space boundaries, and envelope thermal transmittances directly into a ModelScript DAEBuilder thermal network arena, returning per-zone thermal capacitances, heat-balance equations, and variable/equation counts.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      outdoorTempK: z
        .number()
        .positive()
        .optional()
        .describe("Outdoor ambient boundary temperature in Kelvin (default: 283.15 K / 10 C)"),
      airCapacitanceJPerM3K: z
        .number()
        .positive()
        .optional()
        .describe("Volumetric air thermal capacitance in J/(m3*K) (default: 1206.0)"),
      internalGainWPerM2: z
        .number()
        .nonnegative()
        .optional()
        .describe("Internal occupancy/lighting/equipment heat gain density in W/m2 (default: 10.0)"),
      includeDaeText: z
        .boolean()
        .optional()
        .describe("Include full formatted Modelica/DAE model text in the response (default: true)"),
    },
    withSandbox("ifc_lower_thermal_dae", async (args) => {
      try {
        const result = await handleIfcLowerThermalDae(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_lower_thermal_dae error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_auto_repair",
    "Runs closed-loop autonomous BIM repair across egress, fire rating, thermal envelope, headroom clearance, and 3D MEP-vs-structural clashes using lossless SPF writeback.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      maxIterations: z.number().int().positive().max(10).optional().describe("Max repair iterations (default: 4)"),
      includeRepairedText: z
        .boolean()
        .optional()
        .describe("Include repaired IFC SPF text in response (default: false)"),
    },
    withSandbox("ifc_auto_repair", async (args) => {
      try {
        const result = await handleIfcAutoRepair(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_auto_repair error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_semantic_diff",
    "Computes a GlobalId-keyed semantic diff between two IFC models (immune to #id renumbering), including geometry AABB/volume deltas, Pset/Qto changes, and introduced/resolved clashes.",
    {
      baseSource: z.string().describe("Baseline IFC STEP-21 text or workspace-relative .ifc path"),
      headSource: z.string().describe("Updated IFC STEP-21 text or workspace-relative .ifc path"),
      runComplianceDiff: z
        .boolean()
        .optional()
        .describe("Include 3D clash and verification regression diff (default: true)"),
    },
    withSandbox("ifc_semantic_diff", async (args) => {
      try {
        const result = await handleIfcSemanticDiff(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_semantic_diff error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_export_bcf",
    "Exports 3D clashes and building-code verification witnesses as a buildingSMART BCF 2.1 archive (.bcfzip) with 3D camera viewpoints and element GUID selections.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      projectName: z.string().optional().describe("Optional BCF project name"),
    },
    withSandbox("ifc_export_bcf", async (args) => {
      try {
        const result = await handleIfcExportBcf(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_export_bcf error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_lifecycle_4d5d6d",
    "Computes 4D CPM schedule & spatio-temporal clashes, 5D quantity/cost takeoff, and 6D A1-A5 + B6 whole-life carbon (LCA) from an IFC model.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      lifespanYears: z.number().positive().optional().describe("Operational LCA lifespan in years (default: 60)"),
    },
    withSandbox("ifc_lifecycle_4d5d6d", async (args) => {
      try {
        const result = await handleIfcLifecycle4d5d6d(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_lifecycle_4d5d6d error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_to_ifc5_usd",
    "Compiles an IFC4/IFC4X3 SPF building model into IFC5 ECS OpenUSD (.usda) scene graph with meshes, GlobalIds, and Pset/Qto attributes.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      upAxis: z.enum(["Z", "Y"]).optional().describe("OpenUSD stage upAxis (default: Z)"),
      includeSpaces: z.boolean().optional().describe("Include IFCSPACE volumes (default: true)"),
    },
    withSandbox("ifc_to_ifc5_usd", async (args) => {
      try {
        const result = await handleIfcToIfc5Usd(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_to_ifc5_usd error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_multiphysics_export",
    "Exports IFC building geometry and MEP systems to CalculiX structural FEA (.inp), SU2/OpenFOAM indoor CFD, and EPANET/OpenDSS/SWMM/SSP campus utility co-simulation.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
    },
    withSandbox("ifc_multiphysics_export", async (args) => {
      try {
        const result = await handleIfcMultiphysicsExport(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_multiphysics_export error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_convert_format",
    "Converts IFC models bidirectionally between STEP-21 SPF, ifcJSON 4, ifcXML4, IFC5 OpenUSD (.usda), and IFCZIP (.ifczip, base64).",
    {
      source: z
        .string()
        .describe("Inline IFC content (SPF, ifcJSON, ifcXML, OpenUSD, base64 IFCZIP) or workspace-relative file path"),
      targetFormat: z
        .enum(["spf", "ifcjson", "ifcxml", "ifc5-usd", "ifczip"])
        .describe("Destination IFC serialization format"),
      sourceFormat: z
        .enum(["spf", "ifcjson", "ifcxml", "ifc5-usd", "ifczip"])
        .optional()
        .describe("Optional source format override (auto-detected from content/extension if omitted)"),
      fileName: z
        .string()
        .optional()
        .describe("Optional entry filename inside generated .ifczip archive (default: model.ifc)"),
    },
    withSandbox("ifc_convert_format", async (args) => {
      try {
        const result = await handleIfcConvertFormat(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_convert_format error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_check_where_rules",
    "Evaluates normative IFC4/IFC4X3 EXPRESS WHERE semantic rules across all entities in an IFC model.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
    },
    withSandbox("ifc_check_where_rules", async (args) => {
      try {
        const result = await handleIfcCheckWhereRules(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_check_where_rules error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ifc_verified_edit",
    "Applies parametric IFC writeback edits (setProperty, translate, resize, autoRepair) inside a closed-loop lint + IDS + clash + building-code verification check and flags any regressions.",
    {
      source: z.string().describe("IFC STEP-21 file contents or workspace-relative .ifc file path"),
      idsXml: z.string().optional().describe("Optional IDS 1.0 XML specification or workspace-relative .ids file path"),
      edits: z
        .array(
          z.discriminatedUnion("kind", [
            z.object({
              kind: z.literal("setProperty"),
              entityId: z.number().int().positive(),
              psetName: z.string(),
              propName: z.string(),
              value: z.union([z.string(), z.number(), z.boolean()]),
              valueType: z.string().optional(),
            }),
            z.object({
              kind: z.literal("translate"),
              entityId: z.number().int().positive(),
              dx: z.number().optional(),
              dy: z.number().optional(),
              dz: z.number().optional(),
              rotationZRad: z.number().optional(),
            }),
            z.object({
              kind: z.literal("resize"),
              entityId: z.number().int().positive(),
              width: z.number().optional(),
              height: z.number().optional(),
              depth: z.number().optional(),
            }),
            z.object({
              kind: z.literal("autoRepair"),
              maxIterations: z.number().int().positive().optional(),
            }),
          ]),
        )
        .describe("Ordered list of edits to apply"),
      includePatchedText: z.boolean().optional().describe("Whether to include patchedSpf in output (default true)"),
    },
    withSandbox("ifc_verified_edit", async (args) => {
      try {
        const result = await handleIfcVerifiedEdit(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ifc_verified_edit error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );
}

/** Input arguments for {@link handleIfcAutoRepair}. */
export interface IfcAutoRepairArgs {
  source: string;
  maxIterations?: number | undefined;
  includeRepairedText?: boolean | undefined;
}

/** Structured result returned by `ifc_auto_repair`. */
export interface IfcAutoRepairToolResult {
  converged: boolean;
  iterations: number;
  patchCount: number;
  patchesApplied: IfcAutoRepairResult["patchesApplied"];
  before: IfcAutoRepairResult["before"];
  after: IfcAutoRepairResult["after"];
  repairedText?: string | undefined;
}

/** Direct handler for `ifc_auto_repair`. */
export async function handleIfcAutoRepair(args: IfcAutoRepairArgs): Promise<IfcAutoRepairToolResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const res = await repairIfcModel(content, {
    ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
  });
  return {
    converged: res.converged,
    iterations: res.iterations,
    patchCount: res.patchesApplied.length,
    patchesApplied: res.patchesApplied,
    before: res.before,
    after: res.after,
    ...(args.includeRepairedText ? { repairedText: res.repairedText } : {}),
  };
}

/** Input arguments for {@link handleIfcSemanticDiff}. */
export interface IfcSemanticDiffArgs {
  baseSource: string;
  headSource: string;
  runComplianceDiff?: boolean | undefined;
}

/** Direct handler for `ifc_semantic_diff`. */
export async function handleIfcSemanticDiff(args: IfcSemanticDiffArgs): Promise<IfcSemanticDiffReport> {
  const baseText = resolveIfcOrIdsSource(args.baseSource);
  const headText = resolveIfcOrIdsSource(args.headSource);
  return diffIfcModels(baseText, headText, {
    ...(args.runComplianceDiff !== undefined ? { runComplianceDiff: args.runComplianceDiff } : {}),
  });
}

/** Input arguments for {@link handleIfcExportBcf}. */
export interface IfcExportBcfArgs {
  source: string;
  projectName?: string | undefined;
}

/** Structured result returned by `ifc_export_bcf`. */
export interface IfcExportBcfResult {
  topicCount: number;
  zipByteLength: number;
  entries: string[];
  bcfZipBase64: string;
}

/** Direct handler for `ifc_export_bcf`. */
export async function handleIfcExportBcf(args: IfcExportBcfArgs): Promise<IfcExportBcfResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const meshes = compileIfcDocument(index, { applyVoids: true });
  const clashes = detectIfcClashes(meshes, { index });
  const witnesses = await verifyIfcBuildingCodes(index);
  const bcf = exportFindingsToBcf(clashes, witnesses, {
    index,
    ...(args.projectName !== undefined ? { projectName: args.projectName } : {}),
  });
  return {
    topicCount: bcf.topicCount,
    zipByteLength: bcf.bcfZip.byteLength,
    entries: Array.from(bcf.files.keys()),
    bcfZipBase64: Buffer.from(bcf.bcfZip).toString("base64"),
  };
}

/** Input arguments for {@link handleIfcLifecycle4d5d6d}. */
export interface IfcLifecycle4d5d6dArgs {
  source: string;
  lifespanYears?: number | undefined;
}

/** Structured result returned by `ifc_lifecycle_4d5d6d`. */
export interface IfcLifecycle4d5d6dResult {
  schedule4d: Ifc4dScheduleReport;
  cost5d: Ifc5dCostReport;
  carbon6d: Ifc6dCarbonReport;
}

/** Direct handler for `ifc_lifecycle_4d5d6d`. */
export async function handleIfcLifecycle4d5d6d(args: IfcLifecycle4d5d6dArgs): Promise<IfcLifecycle4d5d6dResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const meshes = compileIfcDocument(index, { applyVoids: true });
  return {
    schedule4d: analyzeIfc4dSchedule(index, meshes),
    cost5d: computeIfc5dCostTakeoff(index, meshes),
    carbon6d: computeIfc6dWholeLifeCarbon(index, meshes, {
      ...(args.lifespanYears !== undefined ? { lifespanYears: args.lifespanYears } : {}),
    }),
  };
}

/** Input arguments for {@link handleIfcToIfc5Usd}. */
export interface IfcToIfc5UsdArgs {
  source: string;
  upAxis?: "Z" | "Y" | undefined;
  includeSpaces?: boolean | undefined;
}

/** Structured result returned by `ifc_to_ifc5_usd`. */
export interface IfcToIfc5UsdResult {
  meshCount: number;
  usdaLength: number;
  usda: string;
}

/** Direct handler for `ifc_to_ifc5_usd`. */
export async function handleIfcToIfc5Usd(args: IfcToIfc5UsdArgs): Promise<IfcToIfc5UsdResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const meshes = compileIfcDocument(index, {
    applyVoids: true,
    includeSpaces: args.includeSpaces ?? true,
  });
  const usda = exportIfcToIfc5Usd(index, meshes, {
    upAxis: args.upAxis ?? "Z",
    includeSpaces: args.includeSpaces ?? true,
  });
  return {
    meshCount: meshes.length,
    usdaLength: usda.length,
    usda,
  };
}

/** Input arguments for {@link handleIfcMultiphysicsExport}. */
export interface IfcMultiphysicsExportArgs {
  source: string;
}

/** Structured result returned by `ifc_multiphysics_export`. */
export interface IfcMultiphysicsExportResult {
  fea: { nodeCount: number; elementCount: number; memberCount: number; inpPreview: string };
  cfd: { patchCount: number; spaceCount: number; su2ConfigPreview: string };
  campus: {
    epanetJunctions: number;
    epanetPipes: number;
    opendssLines: number;
    opendssLoads: number;
    swmmSubcatchments: number;
    sspComponentCount: number;
    sspConnectionCount: number;
  };
}

/** Direct handler for `ifc_multiphysics_export`. */
export async function handleIfcMultiphysicsExport(
  args: IfcMultiphysicsExportArgs,
): Promise<IfcMultiphysicsExportResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const meshes = compileIfcDocument(index, { applyVoids: true });
  const fea = exportIfcToCalculixFea(index, meshes);
  const cfd = exportIfcToIndoorCfd(index, meshes);
  const campus = extractCampusUtilityNetworks(index, meshes);
  return {
    fea: {
      nodeCount: fea.nodeCount,
      elementCount: fea.elementCount,
      memberCount: fea.members.length,
      inpPreview: fea.calculixInp.slice(0, 800),
    },
    cfd: {
      patchCount: cfd.patches.length,
      spaceCount: cfd.spaces.length,
      su2ConfigPreview: cfd.su2Config.slice(0, 800),
    },
    campus: {
      epanetJunctions: campus.epanet.junctionCount,
      epanetPipes: campus.epanet.pipeCount,
      opendssLines: campus.opendss.lineCount,
      opendssLoads: campus.opendss.loadCount,
      swmmSubcatchments: campus.swmm.subcatchmentCount,
      sspComponentCount: campus.ssp.componentCount,
      sspConnectionCount: campus.ssp.connectionCount,
    },
  };
}

/** Supported IFC serialization formats for {@link handleIfcConvertFormat}. */
export type IfcConvertFormat = "spf" | "ifcjson" | "ifcxml" | "ifc5-usd" | "ifczip";

/** Input arguments for {@link handleIfcConvertFormat}. */
export interface IfcConvertFormatArgs {
  source: string;
  targetFormat: IfcConvertFormat;
  sourceFormat?: IfcConvertFormat | undefined;
  fileName?: string | undefined;
}

/** Structured result returned by `ifc_convert_format`. */
export interface IfcConvertFormatResult {
  sourceFormat: IfcConvertFormat;
  targetFormat: IfcConvertFormat;
  fileName?: string | undefined;
  outputLength: number;
  byteLength?: number | undefined;
  output: string;
}

function detectIfcSourceFormat(rawText: string, rawBytes?: Uint8Array): IfcConvertFormat {
  if (rawBytes && rawBytes.byteLength >= 4 && rawBytes[0] === 0x50 && rawBytes[1] === 0x4b) {
    return "ifczip";
  }
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith("UEsDB")) {
    return "ifczip";
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return "ifcjson";
  }
  if (trimmed.startsWith("<")) {
    return "ifcxml";
  }
  if (trimmed.startsWith("#usda")) {
    return "ifc5-usd";
  }
  return "spf";
}

function resolveIfcConversionInput(
  source: string,
  explicitFormat?: IfcConvertFormat,
): { text: string; bytes?: Uint8Array | undefined } {
  if (!source || source.trim() === "") {
    throw new Error("Input 'source' must be a non-empty IFC string, base64 IFCZIP, or workspace file path.");
  }
  const trimmed = source.trim();
  const looksInline =
    trimmed.includes("\n") ||
    trimmed.startsWith("<") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("UEsDB") ||
    trimmed.includes("ISO-10303-21");

  if (!looksInline) {
    const safePath = resolveWorkspacePath(trimmed);
    if (fs.existsSync(safePath)) {
      const rawBuf = fs.readFileSync(safePath);
      const bytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
      const isZipFile =
        explicitFormat === "ifczip" ||
        /\.(ifczip|zip)$/i.test(trimmed) ||
        (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04);
      if (isZipFile) {
        return { text: "", bytes };
      }
      return { text: rawBuf.toString("utf-8") };
    }
    if (/\.(ifc|ifcspf|ifczip|ifcjson|json|ifcxml|xml|usda|usd|ids)$/i.test(trimmed)) {
      throw new Error(`File not found in workspace: '${source}'.`);
    }
  }

  return { text: resolveSourceOrWorkspaceFile(source) };
}

/** Direct handler for `ifc_convert_format`. */
export async function handleIfcConvertFormat(args: IfcConvertFormatArgs): Promise<IfcConvertFormatResult> {
  const input = resolveIfcConversionInput(args.source, args.sourceFormat);
  const sourceFormat = args.sourceFormat ?? detectIfcSourceFormat(input.text, input.bytes);

  let spfText: string;
  let zipEntryName: string | undefined;

  switch (sourceFormat) {
    case "spf":
      spfText = input.text;
      break;
    case "ifcjson":
      spfText = importIfcJsonToSpf(input.text);
      break;
    case "ifcxml":
      spfText = importIfcXmlToSpf(input.text);
      break;
    case "ifc5-usd":
      spfText = importIfc5UsdToIfc4Spf(input.text);
      break;
    case "ifczip": {
      const zipBytes = input.bytes ?? new Uint8Array(Buffer.from(input.text.trim(), "base64"));
      const imported = importIfcZipToSpf(zipBytes);
      spfText = imported.spfText;
      zipEntryName = imported.fileName;
      break;
    }
  }

  switch (args.targetFormat) {
    case "spf":
      return {
        sourceFormat,
        targetFormat: args.targetFormat,
        ...(zipEntryName ? { fileName: zipEntryName } : {}),
        outputLength: spfText.length,
        output: spfText,
      };
    case "ifcjson": {
      const index = indexIfcDocument(spfText);
      const output = exportIfcToIfcJson(index);
      return {
        sourceFormat,
        targetFormat: args.targetFormat,
        outputLength: output.length,
        output,
      };
    }
    case "ifcxml": {
      const index = indexIfcDocument(spfText);
      const output = exportIfcToIfcXml(index);
      return {
        sourceFormat,
        targetFormat: args.targetFormat,
        outputLength: output.length,
        output,
      };
    }
    case "ifc5-usd": {
      const index = indexIfcDocument(spfText);
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const output = exportIfcToIfc5Usd(index, meshes);
      return {
        sourceFormat,
        targetFormat: args.targetFormat,
        outputLength: output.length,
        output,
      };
    }
    case "ifczip": {
      const targetName = args.fileName ?? zipEntryName ?? "model.ifc";
      const zipBytes = exportIfcToZip(spfText, targetName);
      const output = Buffer.from(zipBytes).toString("base64");
      return {
        sourceFormat,
        targetFormat: args.targetFormat,
        fileName: targetName,
        outputLength: output.length,
        byteLength: zipBytes.byteLength,
        output,
      };
    }
  }
}

/** Input arguments for {@link handleIfcCheckWhereRules}. */
export interface IfcCheckWhereRulesArgs {
  source: string;
}

/** Structured result returned by `ifc_check_where_rules`. */
export interface IfcCheckWhereRulesResult {
  schema: string;
  passed: boolean;
  checkedEntities: number;
  passedCount: number;
  violationCount: number;
  violations: IfcDiagnostic[];
}

/** Direct handler for `ifc_check_where_rules`. */
export async function handleIfcCheckWhereRules(args: IfcCheckWhereRulesArgs): Promise<IfcCheckWhereRulesResult> {
  const content = resolveIfcOrIdsSource(args.source);
  const index = indexIfcDocument(content);
  const violations = evaluateExpressWhereRules(index);
  const checkedEntities = index.entities.length;
  const violatingEntityIds = new Set<number>();
  for (const v of violations) {
    if (v.entityId !== undefined) {
      violatingEntityIds.add(v.entityId);
    }
  }
  const passedCount = Math.max(0, checkedEntities - violatingEntityIds.size);
  return {
    schema: index.schema,
    passed: violations.length === 0,
    checkedEntities,
    passedCount,
    violationCount: violations.length,
    violations,
  };
}

/** Supported edit operations inside {@link handleIfcVerifiedEdit}. */
export type IfcVerifiedEditStep =
  | {
      kind: "setProperty";
      entityId: number;
      psetName: string;
      propName: string;
      value: string | number | boolean;
      valueType?: string | undefined;
    }
  | {
      kind: "translate";
      entityId: number;
      dx?: number | undefined;
      dy?: number | undefined;
      dz?: number | undefined;
      rotationZRad?: number | undefined;
    }
  | {
      kind: "resize";
      entityId: number;
      width?: number | undefined;
      height?: number | undefined;
      depth?: number | undefined;
    }
  | {
      kind: "autoRepair";
      maxIterations?: number | undefined;
    };

/** Input arguments for {@link handleIfcVerifiedEdit}. */
export interface IfcVerifiedEditArgs {
  source: string;
  idsXml?: string | undefined;
  edits: IfcVerifiedEditStep[];
  includePatchedText?: boolean | undefined;
}

/** Verification metrics snapshot before/after applying edits. */
export interface IfcVerificationSnapshot {
  lintErrors: number;
  idsFailedChecks: number;
  clashErrors: number;
  failedCodeRules: number;
  totalIssues: number;
}

/** Structured result returned by `ifc_verified_edit`. */
export interface IfcVerifiedEditResult {
  passed: boolean;
  improved: boolean;
  regressed: boolean;
  rollbackRecommended: boolean;
  appliedEdits: number;
  before: IfcVerificationSnapshot;
  after: IfcVerificationSnapshot;
  patchedSpf?: string | undefined;
}

async function measureVerificationSnapshot(spfText: string, idsContent?: string): Promise<IfcVerificationSnapshot> {
  const index = indexIfcDocument(spfText);
  const diags = lintIfcContent(spfText);
  const lintErrors = diags.filter((d) => d.severity === "error").length;

  let idsFailedChecks = 0;
  if (idsContent) {
    idsFailedChecks = generateIdsAuditReport(index, idsContent).failedChecks;
  }

  const meshes = compileIfcDocument(index, { applyVoids: true });
  const clashes = detectIfcClashes(meshes, { index });
  const clashErrors = clashes.filter((c) => c.severity === "error").length;

  const witnesses = await verifyIfcBuildingCodes(index);
  const failedCodeRules = witnesses.filter((w) => !w.passed).length;

  const totalIssues = lintErrors + idsFailedChecks + clashErrors + failedCodeRules;
  return { lintErrors, idsFailedChecks, clashErrors, failedCodeRules, totalIssues };
}

/** Direct handler for `ifc_verified_edit`. */
export async function handleIfcVerifiedEdit(args: IfcVerifiedEditArgs): Promise<IfcVerifiedEditResult> {
  const originalSpf = resolveIfcOrIdsSource(args.source);
  const idsContent = args.idsXml ? resolveIfcOrIdsSource(args.idsXml) : undefined;
  const before = await measureVerificationSnapshot(originalSpf, idsContent);

  let curText = originalSpf;
  let appliedEdits = 0;

  for (const step of args.edits) {
    if (step.kind === "setProperty") {
      curText = updateIfcPropertyValue(
        curText,
        step.entityId,
        step.psetName,
        step.propName,
        step.value,
        step.valueType,
      ).text;
      appliedEdits++;
    } else if (step.kind === "translate") {
      curText = applyIfcPlacementTransform(
        curText,
        step.entityId,
        [step.dx ?? 0, step.dy ?? 0, step.dz ?? 0],
        step.rotationZRad,
      ).text;
      appliedEdits++;
    } else if (step.kind === "resize") {
      curText = resizeIfcElement(curText, step.entityId, {
        ...(step.width !== undefined ? { width: step.width } : {}),
        ...(step.height !== undefined ? { height: step.height } : {}),
        ...(step.depth !== undefined ? { depth: step.depth } : {}),
      }).text;
      appliedEdits++;
    } else if (step.kind === "autoRepair") {
      const repair = await repairIfcModel(curText, { maxIterations: step.maxIterations });
      curText = repair.repairedText;
      appliedEdits++;
    }
  }

  const after = await measureVerificationSnapshot(curText, idsContent);
  const passed = after.totalIssues === 0;
  const improved = after.totalIssues < before.totalIssues;
  const regressed = after.totalIssues > before.totalIssues;
  const rollbackRecommended = regressed || after.lintErrors > before.lintErrors;

  return {
    passed,
    improved,
    regressed,
    rollbackRecommended,
    appliedEdits,
    before,
    after,
    ...(args.includePatchedText !== false ? { patchedSpf: rollbackRecommended ? originalSpf : curText } : {}),
  };
}
