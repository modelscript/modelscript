// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  analyzeIfc4dSchedule,
  compileIfcDocument,
  computeIfc5dCostTakeoff,
  computeIfc6dWholeLifeCarbon,
  createIfcTggTransformer,
  detectIfcClashes,
  diffIfcModels,
  diffIfcModelsSync,
  evaluateExpressWhereRules,
  exportFindingsToBcf,
  exportIfcToCalculixFea,
  exportIfcToIfc5Usd,
  exportIfcToIfcJson,
  exportIfcToIfcXml,
  exportIfcToIndoorCfd,
  exportIfcToZip,
  extractCampusUtilityNetworks,
  extractIfcSummary,
  generateIdsAuditReport,
  ifcPolyglotConfig,
  ifcTggPlan,
  importIfcJsonToSpf,
  importIfcXmlToSpf,
  importIfcZipToSpf,
  indexIfcDocument,
  lintIfcContent,
  lowerIfcToThermalDae,
  optimizeIfcEnvelopePareto,
  parseIdsXml,
  repairIfcModel,
  sliceAllDocumentFloorplans,
  validateIfcAgainstIds,
  verifyIfcBuildingCodes,
  verifyIfcCodePack,
  type CodePackId,
  type IfcClashReportItem,
  type IfcDiagnostic,
  type IfcDocumentIndex,
  type IfcFloorplanSlice,
  type IfcThermalDaeResult,
  type IfcVerificationWitness,
} from "@modelscript/ifc";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError, isCliError } from "../util/cli-error.js";
import { formatLintSeverity, writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

/** Supported `msx ifc <action>` subcommands. */
export type IfcCliAction =
  | "inspect"
  | "lint"
  | "ids"
  | "clash"
  | "verify"
  | "floorplan"
  | "dae"
  | "tgg"
  | "repair"
  | "optimize"
  | "diff"
  | "bcf"
  | "fea"
  | "cfd"
  | "campus"
  | "lifecycle"
  | "to-usd"
  | "to-json"
  | "from-json"
  | "to-xml"
  | "from-xml"
  | "to-zip"
  | "from-zip"
  | "where-check"
  | "pr-gate";

const VALID_IFC_ACTIONS: readonly IfcCliAction[] = [
  "inspect",
  "lint",
  "ids",
  "clash",
  "verify",
  "floorplan",
  "dae",
  "tgg",
  "repair",
  "optimize",
  "diff",
  "bcf",
  "fea",
  "cfd",
  "campus",
  "lifecycle",
  "to-usd",
  "to-json",
  "from-json",
  "to-xml",
  "from-xml",
  "to-zip",
  "from-zip",
  "where-check",
  "pr-gate",
];

/** Options accepted by {@link runIfcCliAction}. */
export interface IfcCliOptions {
  json?: boolean | undefined;
  ids?: string | undefined;
  compare?: string | undefined;
  pack?: CodePackId | undefined;
  minClearance?: number | undefined;
  cutHeight?: number | undefined;
  out?: string | undefined;
}

/** Structured output returned by {@link runIfcCliAction}. */
export interface IfcCliResult {
  action: IfcCliAction;
  file: string;
  passed: boolean;
  data: unknown;
  text: string;
}

function formatDiagnosticsText(file: string, headerLabel: string, diagnostics: readonly IfcDiagnostic[]): string {
  if (diagnostics.length === 0) {
    return `[PASS] ${file}: 0 ${headerLabel} diagnostics detected.`;
  }
  const lines = [`Found ${diagnostics.length} ${headerLabel} diagnostic(s) in ${file}:`];
  for (const d of diagnostics) {
    lines.push(
      `  [${file}:${d.line}:${d.column}] ${formatLintSeverity(d.severity, "plain")} [${d.code}/${d.rule}]: ${d.message}`,
    );
  }
  return lines.join("\n");
}

function formatClashesText(file: string, clashes: readonly IfcClashReportItem[], minClearanceM: number): string {
  if (clashes.length === 0) {
    return `[PASS] ${file}: 0 geometric clashes or clearance violations (minClearance=${minClearanceM} m).`;
  }
  const lines = [`Detected ${clashes.length} clash/clearance issue(s) in ${file} (minClearance=${minClearanceM} m):`];
  for (const c of clashes) {
    lines.push(
      `  [${formatLintSeverity(c.severity, "plain")}] ${c.kind} (${c.elementA.ifcType} #${c.elementA.id} <-> ${c.elementB.ifcType} #${c.elementB.id}): ${c.message}`,
    );
  }
  return lines.join("\n");
}

function formatVerificationText(file: string, witnesses: readonly IfcVerificationWitness[]): string {
  const lines = [`IFC Building-Code Verification Report (${file}):`];
  for (const w of witnesses) {
    const badge = w.passed ? "[PASS]" : "[FAIL]";
    lines.push(`  ${badge} ${w.ruleId} (${w.category}, status=${w.status}): ${w.message}`);
  }
  return lines.join("\n");
}

function formatFloorplansText(file: string, slices: readonly IfcFloorplanSlice[], cutHeightM: number): string {
  const lines = [`IFC 2D Floorplan Slices (${file}, cutHeight=${cutHeightM} m, storeys=${slices.length}):`];
  for (const s of slices) {
    const totalArea = s.spaces.reduce((acc, sp) => acc + sp.areaM2, 0);
    lines.push(
      `  Storey #${s.storeyId} '${s.storeyName}' (elev=${s.elevationM.toFixed(2)} m): ${s.segments.length} segment(s), ${s.spaces.length} space(s) (${totalArea.toFixed(2)} m^2)`,
    );
  }
  return lines.join("\n");
}

function formatDaeText(file: string, daeResult: Omit<IfcThermalDaeResult, "dae">): string {
  const lines = [
    `IFC Thermal DAE Lowering (${file}):`,
    `  Zones: ${daeResult.zoneCount}`,
    `  Variables: ${daeResult.variableCount}`,
    `  Equations: ${daeResult.equationCount}`,
    `  Outdoor Reference: ${daeResult.outdoorTempVarName} = ${daeResult.outdoorTempK.toFixed(2)} K`,
    `  Total Design Heat Flux: ${daeResult.totalDesignHeatFluxW.toFixed(2)} W`,
  ];
  for (const z of daeResult.zones) {
    lines.push(
      `  Zone '${z.spaceName}' (#${z.spaceId}): var=${z.stateVarName}, V=${z.volumeM3.toFixed(2)} m^3, A=${z.floorAreaM2.toFixed(2)} m^2, C=${z.capacitanceJPerK.toFixed(1)} J/K, G=${z.totalConductanceWPerK.toFixed(2)} W/K`,
    );
  }
  return lines.join("\n");
}

function countMatchedEntitiesForTggNode(index: IfcDocumentIndex, sourceNodeType: string): number {
  const upper = sourceNodeType.toUpperCase();
  const direct = index.entitiesByType.get(upper)?.length ?? 0;
  if (direct > 0) return direct;
  if (upper === "IFCBULIDINGELEMENT" || upper === "IFCBUILDINGELEMENT") {
    let total = 0;
    for (const [k, list] of index.entitiesByType) {
      if (
        k.startsWith("IFCWALL") ||
        k.startsWith("IFCSLAB") ||
        k.startsWith("IFCBEAM") ||
        k.startsWith("IFCCOLUMN") ||
        k.startsWith("IFCDOOR") ||
        k.startsWith("IFCWINDOW")
      ) {
        total += list.length;
      }
    }
    return total;
  }
  if (upper === "IFCPRODUCT" || upper === "IFCELEMENT") {
    return index.entities.length;
  }
  return 0;
}

function writeOutFileIfSet(outPath: string | undefined, content: string | Uint8Array): void {
  if (!outPath) return;
  const resolved = path.resolve(process.cwd(), outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (typeof content === "string") {
    fs.writeFileSync(resolved, content, "utf-8");
  } else {
    fs.writeFileSync(resolved, content);
  }
}

/**
 * Execute an `msx ifc <action> <file>` operation in-process and return structured results.
 */
export async function runIfcCliAction(
  action: IfcCliAction | string,
  filePath: string,
  options: IfcCliOptions = {},
): Promise<IfcCliResult> {
  if (!VALID_IFC_ACTIONS.includes(action as IfcCliAction)) {
    throw new Error(`Unknown IFC action '${action}'. Valid actions: ${VALID_IFC_ACTIONS.join(", ")}`);
  }
  const typedAction = action as IfcCliAction;
  const absPath = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Error: IFC file not found: ${absPath}`);
  }
  const useJson = Boolean(options.json);

  if (typedAction === "from-zip") {
    const rawZipBytes = new Uint8Array(fs.readFileSync(absPath));
    const imported = importIfcZipToSpf(rawZipBytes);
    const passed = imported.spfText.trim().length > 0;
    writeOutFileIfSet(options.out, imported.spfText);
    const data = {
      fileName: imported.fileName,
      length: imported.spfText.length,
      spf: imported.spfText,
    };
    const text = useJson ? JSON.stringify(data, null, 2) : imported.spfText;
    return { action: typedAction, file: filePath, passed, data, text };
  }

  const content = fs.readFileSync(absPath, "utf-8");

  if (typedAction === "from-json") {
    const spfText = importIfcJsonToSpf(content);
    const passed = spfText.trim().length > 0;
    writeOutFileIfSet(options.out, spfText);
    const data = { format: "spf", sourceFormat: "ifcjson", length: spfText.length, spf: spfText };
    const text = useJson ? JSON.stringify(data, null, 2) : spfText;
    return { action: typedAction, file: filePath, passed, data, text };
  }

  if (typedAction === "from-xml") {
    const spfText = importIfcXmlToSpf(content);
    const passed = spfText.trim().length > 0;
    writeOutFileIfSet(options.out, spfText);
    const data = { format: "spf", sourceFormat: "ifcxml", length: spfText.length, spf: spfText };
    const text = useJson ? JSON.stringify(data, null, 2) : spfText;
    return { action: typedAction, file: filePath, passed, data, text };
  }

  const index = indexIfcDocument(content);

  switch (typedAction) {
    case "inspect": {
      const summary = extractIfcSummary(content);
      const data = {
        schema: index.schema,
        fileName: summary.fileName,
        originatingSystem: summary.originatingSystem,
        entityCount: index.entities.length,
        storeys: summary.storeys,
        spaceCount: index.entitiesByType.get("IFCSPACE")?.length ?? 0,
        elementCount: summary.elements.length,
        propertySetCount: summary.propertySets.length,
        mepSystemsCount: summary.mepSystems.length,
        mepConnectionsCount: summary.mepConnections.length,
        spaceBoundariesCount: index.spaceBoundaries.length,
        units: index.units,
      };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : [
            `IFC Model Summary (${filePath}):`,
            `  Schema: ${data.schema}`,
            `  Entities: ${data.entityCount}`,
            `  Storeys: ${data.storeys.length}`,
            `  Spaces: ${data.spaceCount}`,
            `  Building/MEP Elements: ${data.elementCount}`,
            `  Property/Quantity Sets: ${data.propertySetCount}`,
            `  MEP Systems / Connections: ${data.mepSystemsCount} / ${data.mepConnectionsCount}`,
            `  Space Boundaries: ${data.spaceBoundariesCount}`,
            `  Length Scale: ${data.units.lengthToMeter} m/unit`,
          ].join("\n");
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "lint": {
      const diagnostics = lintIfcContent(content, index);
      const errorCount = diagnostics.filter((d) => d.severity === "error").length;
      const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
      const infoCount = diagnostics.length - errorCount - warningCount;
      const data = { errorCount, warningCount, infoCount, diagnostics };
      const text = useJson ? JSON.stringify(data, null, 2) : formatDiagnosticsText(filePath, "IFC", diagnostics);
      return { action: typedAction, file: filePath, passed: errorCount === 0, data, text };
    }

    case "ids": {
      if (!options.ids) {
        throw new Error("Error: --ids <path> is required for 'ids' action.");
      }
      const idsAbsPath = path.resolve(process.cwd(), options.ids);
      if (!fs.existsSync(idsAbsPath)) {
        throw new Error(`Error: IDS specification file not found: ${idsAbsPath}`);
      }
      const idsXml = fs.readFileSync(idsAbsPath, "utf-8");
      const specs = parseIdsXml(idsXml);
      const diagnostics = validateIfcAgainstIds(index, specs);
      const errorCount = diagnostics.filter((d) => d.severity === "error").length;
      const data = {
        idsFile: options.ids,
        specificationCount: specs.length,
        specifications: specs.map((s) => s.name),
        errorCount,
        diagnostics,
      };
      const text = useJson ? JSON.stringify(data, null, 2) : formatDiagnosticsText(filePath, "IDS", diagnostics);
      return { action: typedAction, file: filePath, passed: errorCount === 0, data, text };
    }

    case "clash": {
      const minClearanceM = Math.max(0, options.minClearance ?? 0);
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const clashes = detectIfcClashes(meshes, { index, minClearanceM });
      const hardClashCount = clashes.filter((c) => c.kind === "hard-clash").length;
      const softClearanceCount = clashes.filter((c) => c.kind === "soft-clearance").length;
      const data = {
        meshCount: meshes.length,
        minClearanceM,
        clashCount: clashes.length,
        hardClashCount,
        softClearanceCount,
        clashes,
      };
      const text = useJson ? JSON.stringify(data, null, 2) : formatClashesText(filePath, clashes, minClearanceM);
      return { action: typedAction, file: filePath, passed: hardClashCount === 0, data, text };
    }

    case "verify": {
      const witnesses = await verifyIfcBuildingCodes(index);
      const passedCount = witnesses.filter((w) => w.passed).length;
      const failedCount = witnesses.length - passedCount;
      const data = {
        passedCount,
        failedCount,
        witnesses,
      };
      const text = useJson ? JSON.stringify(data, null, 2) : formatVerificationText(filePath, witnesses);
      return { action: typedAction, file: filePath, passed: failedCount === 0, data, text };
    }

    case "floorplan": {
      const cutHeightM = options.cutHeight ?? 1.2;
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const slices = sliceAllDocumentFloorplans(index, meshes, cutHeightM);
      const data = {
        cutHeightM,
        storeyCount: slices.length,
        slices,
      };
      const text = useJson ? JSON.stringify(data, null, 2) : formatFloorplansText(filePath, slices, cutHeightM);
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "dae": {
      const fullDae = lowerIfcToThermalDae(index);
      const data: Omit<IfcThermalDaeResult, "dae"> = {
        outdoorTempVarName: fullDae.outdoorTempVarName,
        outdoorTempVarIndex: fullDae.outdoorTempVarIndex,
        outdoorTempK: fullDae.outdoorTempK,
        zones: fullDae.zones,
        zoneCount: fullDae.zoneCount,
        equationCount: fullDae.equationCount,
        variableCount: fullDae.variableCount,
        totalDesignHeatFluxW: fullDae.totalDesignHeatFluxW,
      };
      const text = useJson ? JSON.stringify(data, null, 2) : formatDaeText(filePath, data);
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "tgg": {
      const transformer = createIfcTggTransformer();
      const ruleSummaries = ifcTggPlan.rules.map((r) => ({
        ruleName: r.ruleName,
        sourceLang: r.sourceLang,
        targetLang: r.targetLang,
        sourceNodeType: r.sourceNodeType,
        targetNodeType: r.targetNodeType,
        matchedEntityCount: countMatchedEntitiesForTggNode(index, r.sourceNodeType),
      }));
      const data = {
        schema: index.schema,
        languages: ifcPolyglotConfig.languages,
        ruleCount: ifcTggPlan.rules.length,
        cpaHasConflicts: ifcTggPlan.cpaReport.hasConflicts,
        isFullyLossless: ifcTggPlan.losslessnessReport.isFullyLossless,
        transformerReady: Boolean(transformer),
        rules: ruleSummaries,
      };
      const passed = !ifcTggPlan.cpaReport.hasConflicts && ifcTggPlan.losslessnessReport.isFullyLossless;
      const languages = Array.isArray(data.languages) ? data.languages : [];
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : [
            `IFC Polyglot TGG Synchronization Plan (${filePath}):`,
            `  Partner Languages (${languages.length}): ${languages.join(", ")}`,
            `  Compiled Rules: ${data.ruleCount} (CPA conflicts: ${data.cpaHasConflicts}, Lossless: ${data.isFullyLossless})`,
            ...ruleSummaries.map(
              (r) =>
                `  - ${r.ruleName}: ${r.sourceNodeType} <-> ${r.targetLang}:${r.targetNodeType} (matched=${r.matchedEntityCount})`,
            ),
          ].join("\n");
      return { action: typedAction, file: filePath, passed, data, text };
    }

    case "repair": {
      const result = await repairIfcModel(content);
      const data = {
        converged: result.converged,
        iterations: result.iterations,
        patchesApplied: result.patchesApplied,
        before: result.before,
        after: result.after,
        repairedText: result.repairedText,
      };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : options.out && options.out.toLowerCase().endsWith(".ifc")
          ? result.repairedText
          : [
              `IFC Auto-Repair (${filePath}):`,
              `  Converged: ${result.converged} in ${result.iterations} iteration(s)`,
              `  Patches Applied: ${result.patchesApplied.length}`,
              `  Clashes: ${result.before.clashCount} -> ${result.after.clashCount}`,
              `  Failed Code Packs: ${result.before.failedRuleCategories.length} -> ${result.after.failedRuleCategories.length}`,
            ].join("\n");
      return { action: typedAction, file: filePath, passed: result.converged, data, text };
    }

    case "optimize": {
      const result = await optimizeIfcEnvelopePareto(content);
      const feasibleCount = result.candidates.filter((c) => c.feasible).length;
      const data = {
        candidateCount: result.candidates.length,
        feasibleCount,
        paretoFront: result.paretoFront,
        recommended: result.recommended,
      };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : [
            `IFC Envelope Pareto Optimization (${filePath}):`,
            `  Evaluated Candidates: ${result.candidates.length} (Feasible: ${feasibleCount})`,
            `  Pareto Front Size: ${result.paretoFront.length}`,
            ...(result.recommended
              ? [
                  `  Recommended: W=${result.recommended.windowU.toFixed(2)} W/m2K, Wall=${result.recommended.wallU.toFixed(2)} W/m2K, Energy=${result.recommended.objectives.annualEnergyKwh.toFixed(1)} kWh/yr, Cost=$${result.recommended.objectives.retrofitCostUsd.toFixed(0)}`,
                ]
              : []),
          ].join("\n");
      return { action: typedAction, file: filePath, passed: result.recommended !== null, data, text };
    }

    case "diff": {
      if (!options.compare) {
        throw new Error("Error: --compare <other.ifc> is required for 'diff' action.");
      }
      const compareAbs = path.resolve(process.cwd(), options.compare);
      if (!fs.existsSync(compareAbs)) {
        throw new Error(`Error: Comparison IFC file not found: ${compareAbs}`);
      }
      const headText = fs.readFileSync(compareAbs, "utf-8");
      const diff = await diffIfcModels(content, headText);
      const text = useJson
        ? JSON.stringify(diff, null, 2)
        : [
            `IFC Semantic Diff (${filePath} -> ${options.compare}):`,
            `  Added: ${diff.added.length}, Removed: ${diff.removed.length}, Modified: ${diff.modified.length}, Unchanged: ${diff.unchangedCount}`,
            `  Clashes Introduced: ${diff.complianceDiff?.introducedClashes.length ?? 0}, Resolved: ${diff.complianceDiff?.resolvedClashes.length ?? 0}`,
          ].join("\n");
      return { action: typedAction, file: filePath, passed: true, data: diff, text };
    }

    case "bcf": {
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const clashes = detectIfcClashes(meshes, { index });
      const witnesses = options.pack
        ? (await verifyIfcCodePack(index, meshes, options.pack)).witnesses
        : await verifyIfcBuildingCodes(index);
      const bcf = exportFindingsToBcf(clashes, witnesses, { index, projectName: path.basename(filePath) });
      if (options.out) {
        fs.mkdirSync(path.dirname(path.resolve(process.cwd(), options.out)), { recursive: true });
        fs.writeFileSync(path.resolve(process.cwd(), options.out), bcf.bcfZip);
      }
      const data = {
        topicCount: bcf.topicCount,
        fileCount: bcf.files.size,
        zipByteLength: bcf.bcfZip.byteLength,
        entries: Array.from(bcf.files.keys()),
      };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : `Exported ${bcf.topicCount} BCF 2.1 issue(s) (${bcf.bcfZip.byteLength} bytes).`;
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "fea": {
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const fea = exportIfcToCalculixFea(index, meshes);
      const text = useJson
        ? JSON.stringify(
            { nodeCount: fea.nodeCount, elementCount: fea.elementCount, members: fea.members, summary: fea.summary },
            null,
            2,
          )
        : fea.calculixInp;
      return { action: typedAction, file: filePath, passed: true, data: fea, text };
    }

    case "cfd": {
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const cfd = exportIfcToIndoorCfd(index, meshes);
      const text = useJson ? JSON.stringify({ patches: cfd.patches, spaces: cfd.spaces }, null, 2) : cfd.su2Config;
      return { action: typedAction, file: filePath, passed: true, data: cfd, text };
    }

    case "campus": {
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const campus = extractCampusUtilityNetworks(index, meshes);
      const text = useJson
        ? JSON.stringify(
            {
              epanet: { junctionCount: campus.epanet.junctionCount, pipeCount: campus.epanet.pipeCount },
              opendss: { lineCount: campus.opendss.lineCount, loadCount: campus.opendss.loadCount },
              swmm: { subcatchmentCount: campus.swmm.subcatchmentCount },
              ssp: { componentCount: campus.ssp.componentCount, connectionCount: campus.ssp.connectionCount },
            },
            null,
            2,
          )
        : campus.ssp.xml;
      return { action: typedAction, file: filePath, passed: true, data: campus, text };
    }

    case "lifecycle": {
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const schedule4d = analyzeIfc4dSchedule(index, meshes);
      const cost5d = computeIfc5dCostTakeoff(index, meshes);
      const carbon6d = computeIfc6dWholeLifeCarbon(index, meshes);
      const data = { schedule4d, cost5d, carbon6d };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : [
            `IFC 4D/5D/6D Lifecycle Analysis (${filePath}):`,
            `  4D Duration: ${schedule4d.totalDurationDays} days (${schedule4d.tasks.length} tasks, ${schedule4d.temporalClashes.length} temporal clashes)`,
            `  5D Total Cost: $${cost5d.totalCost.toFixed(2)} ${cost5d.currency} (${cost5d.lineItems.length} items)`,
            `  6D Whole-Life Carbon: ${carbon6d.totalWholeLifeKgCo2e.toFixed(1)} kgCO2e (${carbon6d.wholeLifeKgCo2PerM2.toFixed(1)} kgCO2e/m2, NetZero=${carbon6d.netZeroCompliant})`,
          ].join("\n");
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "to-usd": {
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const usda = exportIfcToIfc5Usd(index, meshes);
      const data = { usdaLength: usda.length, meshCount: meshes.length, usda };
      const text = useJson ? JSON.stringify(data, null, 2) : usda;
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "to-json": {
      const jsonText = exportIfcToIfcJson(index);
      writeOutFileIfSet(options.out, jsonText);
      const data = { format: "ifcjson", length: jsonText.length, json: jsonText };
      const text = useJson ? JSON.stringify(data, null, 2) : jsonText;
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "to-xml": {
      const xmlText = exportIfcToIfcXml(index);
      writeOutFileIfSet(options.out, xmlText);
      const data = { format: "ifcxml", length: xmlText.length, xml: xmlText };
      const text = useJson ? JSON.stringify(data, null, 2) : xmlText;
      return { action: typedAction, file: filePath, passed: true, data, text };
    }

    case "to-zip": {
      const entryFileName = path.basename(filePath);
      const zipBytes = exportIfcToZip(content, entryFileName);
      writeOutFileIfSet(options.out, zipBytes);
      const base64 = Buffer.from(zipBytes).toString("base64");
      const data = {
        bytes: zipBytes.byteLength,
        base64,
        fileName: entryFileName,
      };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : `Exported IFCZIP archive '${entryFileName}' (${zipBytes.byteLength} bytes).`;
      return { action: typedAction, file: filePath, passed: zipBytes.byteLength > 0, data, text };
    }

    case "where-check": {
      const violations = evaluateExpressWhereRules(index);
      const checkedCount = index.entities.length;
      const violationCount = violations.length;
      const data = { checkedCount, violationCount, violations };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : formatDiagnosticsText(filePath, "EXPRESS WHERE", violations);
      return { action: typedAction, file: filePath, passed: violations.length === 0, data, text };
    }

    case "pr-gate": {
      const lintDiagnostics = lintIfcContent(content);
      const lintErrors = lintDiagnostics.filter((d) => d.severity === "error").length;

      let idsFailedChecks = 0;
      let idsPassRate = 1;
      if (options.ids) {
        const idsAbs = path.resolve(process.cwd(), options.ids);
        if (!fs.existsSync(idsAbs)) {
          throw new Error(`Error: IDS file not found: ${idsAbs}`);
        }
        const idsXml = fs.readFileSync(idsAbs, "utf-8");
        const idsReport = generateIdsAuditReport(index, idsXml);
        idsFailedChecks = idsReport.failedChecks;
        idsPassRate = idsReport.passRate;
      }

      const meshes = compileIfcDocument(index, { applyVoids: true });
      const minClearanceM = options.minClearance ?? 0;
      const clashes = detectIfcClashes(meshes, { index, minClearanceM });
      const clashErrors = clashes.filter((c) => c.severity === "error").length;

      const witnesses = options.pack
        ? (await verifyIfcCodePack(index, meshes, options.pack)).witnesses
        : await verifyIfcBuildingCodes(index);
      const failedCodeRules = witnesses.filter((w) => !w.passed).length;

      let diffSummary: { added: number; removed: number; modified: number; unchanged: number } | undefined;
      if (options.compare) {
        const compareAbs = path.resolve(process.cwd(), options.compare);
        if (!fs.existsSync(compareAbs)) {
          throw new Error(`Error: Comparison IFC file not found: ${compareAbs}`);
        }
        const baseText = fs.readFileSync(compareAbs, "utf-8");
        const diff = diffIfcModelsSync(baseText, content);
        diffSummary = {
          added: diff.added.length,
          removed: diff.removed.length,
          modified: diff.modified.length,
          unchanged: diff.unchangedCount,
        };
      }

      let bcfExportedBytes: number | undefined;
      if (options.out && options.out.toLowerCase().endsWith(".bcfzip")) {
        const bcf = exportFindingsToBcf(clashes, witnesses, {
          version: "3.0",
          index,
          meshes,
          projectName: path.basename(filePath),
        });
        const outAbs = path.resolve(process.cwd(), options.out);
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, bcf.bcfZip);
        bcfExportedBytes = bcf.bcfZip.byteLength;
      }

      const passed = lintErrors === 0 && idsFailedChecks === 0 && clashErrors === 0 && failedCodeRules === 0;
      const data = {
        passed,
        schema: index.schema,
        lintErrors,
        idsFailedChecks,
        idsPassRate,
        clashCount: clashes.length,
        clashErrors,
        failedCodeRules,
        ...(diffSummary ? { diff: diffSummary } : {}),
        ...(bcfExportedBytes !== undefined ? { bcfExportedBytes } : {}),
      };
      const text = useJson
        ? JSON.stringify(data, null, 2)
        : [
            `## IFC PR Gate: ${passed ? "PASS" : "FAIL"} (${filePath})`,
            `- Lint Errors: ${lintErrors}`,
            `- IDS Failed Checks: ${idsFailedChecks} (Pass Rate: ${(idsPassRate * 100).toFixed(1)}%)`,
            `- Clashes: ${clashes.length} total (${clashErrors} hard errors)`,
            `- Code Compliance Failures: ${failedCodeRules} / ${witnesses.length}`,
            ...(diffSummary
              ? [
                  `- Semantic Diff vs ${options.compare}: +${diffSummary.added} / -${diffSummary.removed} / ~${diffSummary.modified}`,
                ]
              : []),
            ...(bcfExportedBytes !== undefined ? [`- Exported BCF 3.0 Archive: ${bcfExportedBytes} bytes`] : []),
          ].join("\n");
      return { action: typedAction, file: filePath, passed, data, text };
    }
  }
}

export const IfcCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "ifc <action> [file]",
  describe:
    "Inspect, lint, validate IDS, check EXPRESS WHERE rules, detect 3D clashes, verify/repair codes, diff/BCF, convert JSON/XML/ZIP/IFC5-USD, export FEA/CFD/campus, and run 4D/5D/6D/DAE/TGG for IFC models (.ifc, .ifcspf, .ifczip)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe:
          "Action: inspect | lint | ids | clash | verify | floorplan | dae | tgg | repair | optimize | diff | bcf | fea | cfd | campus | lifecycle | to-usd | to-json | from-json | to-xml | from-xml | to-zip | from-zip | where-check | pr-gate",
        choices: VALID_IFC_ACTIONS,
      })
      .positional("file", {
        type: "string",
        describe: "Input IFC file (.ifc, .ifcspf, .ifczip, .json, .xml)",
      })
      .option("json", {
        type: "boolean",
        default: false,
        describe: "Emit machine-readable JSON output",
      })
      .option("ids", {
        type: "string",
        describe: "Path to buildingSMART IDS XML file (.ids) for 'ids' validation",
      })
      .option("compare", {
        type: "string",
        describe: "Path to comparison IFC file for semantic 'diff'",
      })
      .option("pack", {
        type: "string",
        choices: ["IBC-2024", "ADA-2010", "ASHRAE-90.1-2022", "NFPA-101"] as const,
        describe: "Executable code pack preset for 'bcf'",
      })
      .option("min-clearance", {
        type: "number",
        default: 0,
        describe: "Minimum required clearance in meters for 'clash' detection",
      })
      .option("cut-height", {
        type: "number",
        default: 1.2,
        describe: "Cut height above storey elevation in meters for 'floorplan' slicing",
      })
      .option("out", {
        alias: ["o", "output"],
        type: "string",
        describe: "Output file path",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const file = argv["file"] as string | undefined;
    if (!file) {
      throw new CliError("Error: No input IFC file provided.", {
        exitCode: 1,
        code: "NO_INPUT_FILES",
      });
    }

    try {
      const minClearanceRaw = argv["minClearance"] ?? argv["min-clearance"];
      const cutHeightRaw = argv["cutHeight"] ?? argv["cut-height"];
      const outPath = argv["out"] as string | undefined;
      const result = await runIfcCliAction(action, file, {
        json: Boolean(argv["json"]),
        ids: typeof argv["ids"] === "string" ? argv["ids"] : undefined,
        compare: typeof argv["compare"] === "string" ? argv["compare"] : undefined,
        pack: typeof argv["pack"] === "string" ? (argv["pack"] as CodePackId) : undefined,
        minClearance: typeof minClearanceRaw === "number" ? minClearanceRaw : undefined,
        cutHeight: typeof cutHeightRaw === "number" ? cutHeightRaw : undefined,
        out: outPath,
      });

      const isBinaryOut =
        Boolean(outPath) &&
        (action === "bcf" ||
          action === "to-zip" ||
          (action === "pr-gate" && outPath!.toLowerCase().endsWith(".bcfzip")));
      if (!isBinaryOut) {
        writeOrPreviewTextOutput(result.text, outPath, {
          writtenMessage: (_resolvedPath, rawOut) => `Saved IFC ${action} output to: ${rawOut}`,
        });
      } else {
        console.log(`Saved IFC ${action} output to: ${outPath}`);
      }

      if (!result.passed) {
        process.exitCode = 1;
      }
    } catch (err: unknown) {
      if (isCliError(err)) throw err;
      throw new CliError(err instanceof Error ? err.message : String(err), {
        exitCode: 1,
        code: "IFC_ERROR",
        cause: err,
      });
    }
  },
};
