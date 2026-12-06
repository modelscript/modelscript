// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CODE_PACK_PRESETS,
  compileIfcDocument,
  detectIfcClashes,
  diffIfcModels,
  evaluateExpressWhereRules,
  exportIfcToIfc5Usd,
  exportIfcToIfcJson,
  exportIfcToIfcXml,
  extractIfcSummary,
  extractParamString,
  importIfc5UsdToIfc4Spf,
  importIfcJsonToSpf,
  importIfcXmlToSpf,
  indexIfcDocument,
  isSubtypeOf,
  lintIfcContent,
  parseIdsXml,
  repairIfcModel,
  validateIfcAgainstIds,
  verifyIfcBuildingCodes,
  verifyIfcCodePack,
  type CodePackId,
  type CodeRulePack,
  type CodeThresholds,
  type IfcDiagnostic,
  type IfcSpatialNode,
  type RepairIfcOptions,
} from "@modelscript/ifc";
import express from "express";
import { publicErrorMessage } from "../util/http-error.js";

export const MAX_IFC_BYTES = 10 * 1024 * 1024;

export type IfcConvertFormat = "spf" | "ifcjson" | "ifcxml" | "ifc5-usd";

const VALID_CONVERT_FORMATS = new Set<IfcConvertFormat>(["spf", "ifcjson", "ifcxml", "ifc5-usd"]);

const DEFAULT_RDF_BASE_URI = "https://modelscript.org/ifc/";

const COMMON_IFC_PASCAL_NAMES: Record<string, string> = {
  IFCPROJECT: "IfcProject",
  IFCPROJECTLIBRARY: "IfcProjectLibrary",
  IFCSITE: "IfcSite",
  IFCBUILDING: "IfcBuilding",
  IFCBUILDINGSTOREY: "IfcBuildingStorey",
  IFCSPACE: "IfcSpace",
  IFCSPATIALZONE: "IfcSpatialZone",
  IFCWALL: "IfcWall",
  IFCWALLSTANDARDCASE: "IfcWallStandardCase",
  IFCWALLELEMENTEDCASE: "IfcWallElementedCase",
  IFCCURTAINWALL: "IfcCurtainWall",
  IFCSLAB: "IfcSlab",
  IFCSLABSTANDARDCASE: "IfcSlabStandardCase",
  IFCROOF: "IfcRoof",
  IFCBEAM: "IfcBeam",
  IFCBEAMSTANDARDCASE: "IfcBeamStandardCase",
  IFCCOLUMN: "IfcColumn",
  IFCCOLUMNSTANDARDCASE: "IfcColumnStandardCase",
  IFCMEMBER: "IfcMember",
  IFCPLATE: "IfcPlate",
  IFCDOOR: "IfcDoor",
  IFCDOORSTANDARDCASE: "IfcDoorStandardCase",
  IFCWINDOW: "IfcWindow",
  IFCWINDOWSTANDARDCASE: "IfcWindowStandardCase",
  IFCSTAIR: "IfcStair",
  IFCSTAIRFLIGHT: "IfcStairFlight",
  IFCRAMP: "IfcRamp",
  IFCRAILING: "IfcRailing",
  IFCCOVERING: "IfcCovering",
  IFCFOOTING: "IfcFooting",
  IFCPILE: "IfcPile",
  IFCOPENINGELEMENT: "IfcOpeningElement",
  IFCOPENINGSTANDARDCASE: "IfcOpeningStandardCase",
  IFCFURNISHINGELEMENT: "IfcFurnishingElement",
  IFCFURNITURE: "IfcFurniture",
  IFCBUILDINGELEMENTPROXY: "IfcBuildingElementProxy",
  IFCDUCTSEGMENT: "IfcDuctSegment",
  IFCDUCTFITTING: "IfcDuctFitting",
  IFCPIPESEGMENT: "IfcPipeSegment",
  IFCPIPEFITTING: "IfcPipeFitting",
  IFCDISTRIBUTIONPORT: "IfcDistributionPort",
  IFCDISTRIBUTIONSYSTEM: "IfcDistributionSystem",
  IFCDISTRIBUTIONELEMENT: "IfcDistributionElement",
  IFCFLOWTERMINAL: "IfcFlowTerminal",
  IFCAIRTERMINAL: "IfcAirTerminal",
  IFCPROPERTYSET: "IfcPropertySet",
};

const BOT_SPATIAL_CLASS: Record<string, string> = {
  IFCSITE: "bot:Site",
  IFCBUILDING: "bot:Building",
  IFCBUILDINGSTOREY: "bot:Storey",
  IFCSPACE: "bot:Space",
};

function toPascalIfcType(upperType: string): string {
  const upper = upperType.trim().toUpperCase();
  const known = COMMON_IFC_PASCAL_NAMES[upper];
  if (known) return known;
  if (upper.startsWith("IFC") && upper.length > 3) {
    return `Ifc${upper.slice(3, 4)}${upper.slice(4).toLowerCase()}`;
  }
  return upper;
}

function escapeTurtleString(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else out += ch;
  }
  return out;
}

function formatTurtleString(value: string): string {
  return `"${escapeTurtleString(value)}"`;
}

function formatTurtleLiteral(value: string | number | boolean): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return formatTurtleString(String(value));
}

function sanitizeLocalName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (cleaned.length === 0) return "prop";
  if (/^[0-9]/.test(cleaned)) return `p_${cleaned}`;
  return cleaned;
}

function normalizeBaseUri(baseUri?: string): string {
  const trimmed = baseUri?.trim();
  if (!trimmed) return DEFAULT_RDF_BASE_URI;
  const sanitized = trimmed.replace(/[<>\s]/g, "");
  if (!sanitized) return DEFAULT_RDF_BASE_URI;
  if (sanitized.endsWith("/") || sanitized.endsWith("#") || sanitized.endsWith(":")) {
    return sanitized;
  }
  return `${sanitized}/`;
}

/**
 * Converts an IFC STEP-21 document into valid RDF Turtle covering the spatial hierarchy
 * (BOT + IFC OWL), building/MEP elements (`GlobalId`, `ifcType`, `name`, `storey`/`parent`),
 * and attached PropertySets (`Pset_*`).
 */
export function ifcToRdfTurtle(documentText: string, baseUri?: string): { turtle: string; tripleCount: number } {
  const index = indexIfcDocument(documentText);
  const resolvedBase = normalizeBaseUri(baseUri);

  const triples: string[] = [];
  const seen = new Set<string>();
  const directParentByEntityId = new Map<number, number>();

  const addTriple = (s: string, p: string, o: string): void => {
    const line = `${s} ${p} ${o} .`;
    if (!seen.has(line)) {
      seen.add(line);
      triples.push(line);
    }
  };

  const walkSpatialNode = (node: IfcSpatialNode, parentId?: number): void => {
    const subj = `model:entity_${node.id}`;
    addTriple(subj, "a", `ifc:${toPascalIfcType(node.ifcType)}`);
    const botClass = BOT_SPATIAL_CLASS[node.ifcType] ?? (node.ifcType === "IFCPROJECT" ? undefined : "bot:Zone");
    if (botClass) {
      addTriple(subj, "a", botClass);
    }
    addTriple(subj, "rdfs:label", formatTurtleString(node.name));
    addTriple(subj, "ifc:ifcType", formatTurtleString(node.ifcType));
    addTriple(subj, "ifc:name", formatTurtleString(node.name));
    if (node.globalId) {
      addTriple(subj, "ifc:globalId", formatTurtleString(node.globalId));
    }
    if (node.longName) {
      addTriple(subj, "ifc:longName", formatTurtleString(node.longName));
    }
    if (node.elevationM !== undefined && Number.isFinite(node.elevationM)) {
      addTriple(subj, "ifc:elevation", String(node.elevationM));
    }
    if (parentId !== undefined) {
      directParentByEntityId.set(node.id, parentId);
      addTriple(subj, "model:parent", `model:entity_${parentId}`);
    }

    for (const child of node.children) {
      const childRef = `model:entity_${child.id}`;
      if (node.ifcType === "IFCSITE" && child.ifcType === "IFCBUILDING") {
        addTriple(subj, "bot:hasBuilding", childRef);
      } else if (node.ifcType === "IFCBUILDING" && child.ifcType === "IFCBUILDINGSTOREY") {
        addTriple(subj, "bot:hasStorey", childRef);
      } else if (node.ifcType === "IFCBUILDINGSTOREY" && child.ifcType === "IFCSPACE") {
        addTriple(subj, "bot:hasSpace", childRef);
      } else {
        addTriple(subj, "bot:containsZone", childRef);
      }
      walkSpatialNode(child, node.id);
    }

    for (const elemId of node.containedElementIds) {
      const elemRef = `model:entity_${elemId}`;
      addTriple(subj, "bot:containsElement", elemRef);
      if (!directParentByEntityId.has(elemId)) {
        directParentByEntityId.set(elemId, node.id);
      }
      addTriple(elemRef, "model:parent", subj);
      if (node.ifcType === "IFCBUILDINGSTOREY") {
        addTriple(elemRef, "model:storey", subj);
      }
    }
  };

  for (const root of index.spatialTree) {
    walkSpatialNode(root);
  }

  for (const ent of index.entities) {
    const isElement = isSubtypeOf(ent.type, "IFCELEMENT");
    const isProduct = ent.type === "IFCPROJECT" || isSubtypeOf(ent.type, "IFCPRODUCT");
    if (!isElement && !isProduct) continue;

    const subj = `model:entity_${ent.id}`;
    addTriple(subj, "a", `ifc:${toPascalIfcType(ent.type)}`);
    if (isElement) {
      addTriple(subj, "a", "bot:Element");
    }

    const guid = extractParamString(ent.args[0]);
    const name = extractParamString(ent.args[2]) ?? ent.rawId;
    addTriple(subj, "rdfs:label", formatTurtleString(name));
    addTriple(subj, "ifc:ifcType", formatTurtleString(ent.type));
    addTriple(subj, "ifc:name", formatTurtleString(name));
    if (guid) {
      addTriple(subj, "ifc:globalId", formatTurtleString(guid));
    }

    const storeyId = index.containedInStoreyByElementId.get(ent.id);
    if (storeyId !== undefined) {
      const storeyRef = `model:entity_${storeyId}`;
      addTriple(subj, "model:storey", storeyRef);
      if (!directParentByEntityId.has(ent.id)) {
        addTriple(subj, "model:parent", storeyRef);
      }
    }
  }

  for (const [elemId, psets] of index.propertySetsByElementId.entries()) {
    const elemSubj = `model:entity_${elemId}`;
    for (const pset of psets) {
      const psetSubj = `model:pset_${pset.id}`;
      addTriple(elemSubj, "ifc:hasPropertySet", psetSubj);
      addTriple(psetSubj, "a", "ifc:IfcPropertySet");
      addTriple(psetSubj, "rdfs:label", formatTurtleString(pset.name));
      addTriple(psetSubj, "ifc:name", formatTurtleString(pset.name));
      if (pset.globalId) {
        addTriple(psetSubj, "ifc:globalId", formatTurtleString(pset.globalId));
      }
      for (const [propName, propVal] of Object.entries(pset.properties)) {
        if (propVal.value === null) continue;
        addTriple(psetSubj, `model:${sanitizeLocalName(propName)}`, formatTurtleLiteral(propVal.value));
      }
    }
  }

  const prefixes = [
    "@prefix ifc: <http://standards.buildingsmart.org/IFC/DEV/IFC4/ADD2_TC1/OWL#> .",
    "@prefix bot: <https://w3id.org/bot#> .",
    "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .",
    `@prefix model: <${resolvedBase}> .`,
  ];

  const turtle = `${prefixes.join("\n")}\n\n${triples.join("\n")}\n`;
  return { turtle, tripleCount: triples.length };
}

function validateDocumentText(
  raw: unknown,
  fieldName = "documentText",
): { ok: true; text: string } | { ok: false; status: number; error: string } {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, status: 400, error: `Missing ${fieldName}` };
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_IFC_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `${fieldName} exceeds maximum size of ${MAX_IFC_BYTES} bytes`,
    };
  }
  return { ok: true, text: raw };
}

function detectIfcFormat(documentText: string, fileName?: string): IfcConvertFormat {
  const head = documentText.trimStart();
  if (/^ISO-10303-21\b/i.test(head)) return "spf";
  if (head.startsWith("#usda")) return "ifc5-usd";
  if (head.startsWith("{") || head.startsWith("[")) return "ifcjson";
  if (head.startsWith("<")) return "ifcxml";

  const ext = fileName ? fileName.trim().toLowerCase() : "";
  if (ext.endsWith(".ifcjson") || ext.endsWith(".json")) return "ifcjson";
  if (ext.endsWith(".ifcxml") || ext.endsWith(".xml")) return "ifcxml";
  if (ext.endsWith(".usda") || ext.endsWith(".usd")) return "ifc5-usd";
  return "spf";
}

function extractRepairOptions(body: unknown): RepairIfcOptions {
  if (!body || typeof body !== "object") return {};
  const record = body as Record<string, unknown>;
  const opts: RepairIfcOptions = {};
  if (typeof record["maxIterations"] === "number" && Number.isFinite(record["maxIterations"])) {
    opts.maxIterations = record["maxIterations"];
  }
  if (Array.isArray(record["rules"])) {
    opts.rules = record["rules"] as CodeRulePack[];
  }
  if (record["thresholds"] && typeof record["thresholds"] === "object" && !Array.isArray(record["thresholds"])) {
    opts.thresholds = record["thresholds"] as CodeThresholds;
  }
  if (record["clashOptions"] && typeof record["clashOptions"] === "object" && !Array.isArray(record["clashOptions"])) {
    opts.clashOptions = record["clashOptions"] as NonNullable<RepairIfcOptions["clashOptions"]>;
  }
  if (typeof record["useZ3"] === "boolean") {
    opts.useZ3 = record["useZ3"];
  }
  if (typeof record["clearanceMarginM"] === "number" && Number.isFinite(record["clearanceMarginM"])) {
    opts.clearanceMarginM = record["clearanceMarginM"];
  }
  if (typeof record["targetDoorWidthM"] === "number" && Number.isFinite(record["targetDoorWidthM"])) {
    opts.targetDoorWidthM = record["targetDoorWidthM"];
  }
  if (typeof record["targetWindowU"] === "number" && Number.isFinite(record["targetWindowU"])) {
    opts.targetWindowU = record["targetWindowU"];
  }
  if (typeof record["targetWallU"] === "number" && Number.isFinite(record["targetWallU"])) {
    opts.targetWallU = record["targetWallU"];
  }
  return opts;
}

/**
 * REST routes for IFC4 / IFC4X3_ADD2 OpenBIM inspection, linting (IDS + EXPRESS WHERE),
 * 3D clash detection, formal code verification, autonomous repair, semantic diffing,
 * multi-format conversion (SPF / ifcJSON / ifcXML / IFC5 OpenUSD), and RDF Turtle export.
 */
export function ifcRouter(): express.Router {
  const router = express.Router();

  const requireIfcAuth: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] === "production" || process.env["STRICT_SIM_AUTH"] === "true") {
      const user = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user;
      if (!user?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
    }
    next();
  };

  // 1. POST /api/v1/ifc/inspect
  router.post("/inspect", requireIfcAuth, (req, res) => {
    try {
      const check = validateDocumentText(req.body?.documentText);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
      const index = indexIfcDocument(check.text);
      const summary = extractIfcSummary(check.text);
      res.json({
        schema: index.schema,
        header: index.header,
        totalEntities: index.entities.length,
        units: index.units,
        summary,
        spatialTree: index.spatialTree,
      });
    } catch (err: unknown) {
      console.error("[IFC] POST /inspect error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to inspect IFC document") });
    }
  });

  // 2. POST /api/v1/ifc/lint
  router.post("/lint", requireIfcAuth, (req, res) => {
    try {
      const { documentText, idsXml, checkWhereRules } = req.body ?? {};
      const check = validateDocumentText(documentText);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
      if (idsXml !== undefined && idsXml !== null && typeof idsXml !== "string") {
        res.status(400).json({ error: "idsXml must be a string" });
        return;
      }
      if (checkWhereRules !== undefined && typeof checkWhereRules !== "boolean") {
        res.status(400).json({ error: "checkWhereRules must be a boolean" });
        return;
      }

      const diagnostics = lintIfcContent(check.text);
      const hasIdsXml = typeof idsXml === "string" && idsXml.trim().length > 0;
      const runWhere = checkWhereRules === true;
      const index = hasIdsXml || runWhere ? indexIfcDocument(check.text) : undefined;

      let idsReport:
        | {
            specificationCount: number;
            failureCount: number;
            diagnostics: IfcDiagnostic[];
            passed: boolean;
          }
        | undefined;
      if (hasIdsXml && index) {
        const specs = parseIdsXml(idsXml);
        const idsDiagnostics = validateIfcAgainstIds(index, specs);
        idsReport = {
          specificationCount: specs.length,
          failureCount: idsDiagnostics.length,
          diagnostics: idsDiagnostics,
          passed: idsDiagnostics.length === 0,
        };
      }

      let whereViolations: IfcDiagnostic[] | undefined;
      if (runWhere && index) {
        whereViolations = evaluateExpressWhereRules(index);
      }

      const lintErrors = diagnostics.some((d) => d.severity === "error");
      const idsFailed = idsReport ? !idsReport.passed : false;
      const whereFailed = whereViolations ? whereViolations.some((d) => d.severity === "error") : false;
      const passed = !lintErrors && !idsFailed && !whereFailed;

      res.json({
        diagnosticCount: diagnostics.length,
        diagnostics,
        ...(idsReport !== undefined ? { idsReport } : {}),
        ...(whereViolations !== undefined ? { whereViolations } : {}),
        passed,
      });
    } catch (err: unknown) {
      console.error("[IFC] POST /lint error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to lint IFC document") });
    }
  });

  // 3. POST /api/v1/ifc/clash
  router.post("/clash", requireIfcAuth, (req, res) => {
    try {
      const { documentText, minClearanceM } = req.body ?? {};
      const check = validateDocumentText(documentText);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
      if (
        minClearanceM !== undefined &&
        (typeof minClearanceM !== "number" || !Number.isFinite(minClearanceM) || minClearanceM < 0)
      ) {
        res.status(400).json({ error: "minClearanceM must be a non-negative finite number" });
        return;
      }

      const index = indexIfcDocument(check.text);
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const clashes = detectIfcClashes(meshes, {
        index,
        ...(minClearanceM !== undefined ? { minClearanceM } : {}),
      });

      res.json({
        clashCount: clashes.length,
        clashes,
        passed: clashes.length === 0,
      });
    } catch (err: unknown) {
      console.error("[IFC] POST /clash error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to detect IFC clashes") });
    }
  });

  // 4. POST /api/v1/ifc/verify
  router.post("/verify", requireIfcAuth, async (req, res) => {
    try {
      const { documentText, pack, thresholds, rules } = req.body ?? {};
      const check = validateDocumentText(documentText);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }

      if (pack !== undefined) {
        if (typeof pack !== "string" || !(pack in CODE_PACK_PRESETS)) {
          res.status(400).json({
            error: `Invalid pack '${String(pack)}'. Expected one of: ${Object.keys(CODE_PACK_PRESETS).join(", ")}`,
          });
          return;
        }
        const index = indexIfcDocument(check.text);
        const meshes = compileIfcDocument(index, { applyVoids: true });
        const report = await verifyIfcCodePack(index, meshes, pack as CodePackId);
        res.json(report);
        return;
      }

      if (rules !== undefined && !Array.isArray(rules)) {
        res.status(400).json({ error: "rules must be an array of rule pack identifiers" });
        return;
      }
      if (
        thresholds !== undefined &&
        (typeof thresholds !== "object" || thresholds === null || Array.isArray(thresholds))
      ) {
        res.status(400).json({ error: "thresholds must be an object" });
        return;
      }

      const index = indexIfcDocument(check.text);
      const witnesses = await verifyIfcBuildingCodes(index, {
        ...(rules !== undefined ? { rules: rules as CodeRulePack[] } : {}),
        ...(thresholds !== undefined ? { thresholds: thresholds as CodeThresholds } : {}),
      });
      res.json({
        passed: witnesses.every((w) => w.passed),
        witnesses,
      });
    } catch (err: unknown) {
      console.error("[IFC] POST /verify error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to verify IFC building codes") });
    }
  });

  // 5. POST /api/v1/ifc/repair
  router.post("/repair", requireIfcAuth, async (req, res) => {
    try {
      const check = validateDocumentText(req.body?.documentText);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
      const options = extractRepairOptions(req.body);
      const result = await repairIfcModel(check.text, options);
      res.json({
        converged: result.converged,
        patchesApplied: result.patchesApplied,
        patchedSpf: result.repairedText,
        finalClashes: result.after.clashes,
        verification: {
          passed: result.after.passedAllRules,
          passedAllRules: result.after.passedAllRules,
          failedRuleCategories: result.after.failedRuleCategories,
          witnesses: result.after.witnesses,
          iterations: result.iterations,
        },
      });
    } catch (err: unknown) {
      console.error("[IFC] POST /repair error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to repair IFC model") });
    }
  });

  // 6. POST /api/v1/ifc/diff
  router.post("/diff", requireIfcAuth, async (req, res) => {
    try {
      const { baseText, targetText } = req.body ?? {};
      const baseCheck = validateDocumentText(baseText, "baseText");
      if (!baseCheck.ok) {
        res.status(baseCheck.status).json({ error: baseCheck.error });
        return;
      }
      const targetCheck = validateDocumentText(targetText, "targetText");
      if (!targetCheck.ok) {
        res.status(targetCheck.status).json({ error: targetCheck.error });
        return;
      }
      const report = await diffIfcModels(baseCheck.text, targetCheck.text);
      res.json(report);
    } catch (err: unknown) {
      console.error("[IFC] POST /diff error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to diff IFC models") });
    }
  });

  // 7. POST /api/v1/ifc/convert
  router.post("/convert", requireIfcAuth, (req, res) => {
    try {
      const { documentText, targetFormat, sourceFormat, fileName } = req.body ?? {};
      const check = validateDocumentText(documentText);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
      if (typeof targetFormat !== "string" || !VALID_CONVERT_FORMATS.has(targetFormat as IfcConvertFormat)) {
        res.status(400).json({
          error: "Invalid or missing targetFormat. Expected one of: spf, ifcjson, ifcxml, ifc5-usd",
        });
        return;
      }
      if (
        sourceFormat !== undefined &&
        (typeof sourceFormat !== "string" || !VALID_CONVERT_FORMATS.has(sourceFormat as IfcConvertFormat))
      ) {
        res.status(400).json({
          error: "Invalid sourceFormat. Expected one of: spf, ifcjson, ifcxml, ifc5-usd",
        });
        return;
      }
      if (fileName !== undefined && typeof fileName !== "string") {
        res.status(400).json({ error: "fileName must be a string" });
        return;
      }

      const resolvedSource: IfcConvertFormat = sourceFormat
        ? (sourceFormat as IfcConvertFormat)
        : detectIfcFormat(check.text, fileName);

      let spfText: string;
      switch (resolvedSource) {
        case "spf":
          spfText = check.text;
          break;
        case "ifcjson":
          spfText = importIfcJsonToSpf(check.text);
          break;
        case "ifcxml":
          spfText = importIfcXmlToSpf(check.text);
          break;
        case "ifc5-usd":
          spfText = importIfc5UsdToIfc4Spf(check.text);
          break;
      }

      const index = indexIfcDocument(spfText);
      const resolvedTarget = targetFormat as IfcConvertFormat;
      let content: string;
      switch (resolvedTarget) {
        case "spf":
          content = spfText;
          break;
        case "ifcjson":
          content = exportIfcToIfcJson(index);
          break;
        case "ifcxml":
          content = exportIfcToIfcXml(index);
          break;
        case "ifc5-usd": {
          const meshes = compileIfcDocument(index, { applyVoids: true });
          content = exportIfcToIfc5Usd(index, meshes);
          break;
        }
      }

      res.json({
        format: resolvedTarget,
        content,
        entityCount: index.entities.length,
      });
    } catch (err: unknown) {
      console.error("[IFC] POST /convert error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to convert IFC document") });
    }
  });

  // 8. POST /api/v1/ifc/rdf
  router.post("/rdf", requireIfcAuth, (req, res) => {
    try {
      const { documentText, baseUri, format } = req.body ?? {};
      const check = validateDocumentText(documentText);
      if (!check.ok) {
        res.status(check.status).json({ error: check.error });
        return;
      }
      if (baseUri !== undefined && typeof baseUri !== "string") {
        res.status(400).json({ error: "baseUri must be a string" });
        return;
      }

      const { turtle, tripleCount } = ifcToRdfTurtle(check.text, baseUri);
      const acceptHeader = typeof req.headers["accept"] === "string" ? req.headers["accept"].toLowerCase() : "";
      if (format === "turtle" || acceptHeader.includes("text/turtle")) {
        res.setHeader("Content-Type", "text/turtle; charset=utf-8");
        res.send(turtle);
        return;
      }
      res.json({ turtle, tripleCount });
    } catch (err: unknown) {
      console.error("[IFC] POST /rdf error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to export IFC as RDF Turtle") });
    }
  });

  return router;
}
