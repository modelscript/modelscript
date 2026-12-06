// SPDX-License-Identifier: AGPL-3.0-or-later

import { escapeXml, extractFirstElementText, extractXmlElements, stripXmlElements } from "./xml-utils.js";

// ── DEXPI / Proteus XML P&ID ────────────────────────────────────────

export interface DexpiNozzle {
  id: string;
  tagName?: string | undefined;
  componentClass: string;
  componentClassUri?: string | undefined;
  nominalDiameter?: string | undefined;
}

export interface DexpiEquipment {
  id: string;
  tagName: string;
  componentClass: string;
  componentClassUri?: string | undefined;
  nozzles: DexpiNozzle[];
  attributes?: Record<string, string> | undefined;
}

export interface DexpiPipingNetworkSegment {
  id: string;
  tagName?: string | undefined;
  componentClass: string;
  systemId?: string | undefined;
  fromId?: string | undefined;
  toId?: string | undefined;
  fromNode?: string | undefined;
  toNode?: string | undefined;
}

export interface DexpiInstrumentationFunction {
  id: string;
  tagName: string;
  componentClass: string;
  componentClassUri?: string | undefined;
  processVariable?: string | undefined;
  targetId?: string | undefined;
}

export interface DexpiPidModel {
  schemaVersion?: string | undefined;
  originatingSystem?: string | undefined;
  equipment: DexpiEquipment[];
  pipingNetworkSegments: DexpiPipingNetworkSegment[];
  instrumentationFunctions: DexpiInstrumentationFunction[];
}

function parseGenericAttributes(xml: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const attrEl of extractXmlElements(xml, "GenericAttribute")) {
    const name = attrEl.attrs["Name"] ?? attrEl.attrs["name"];
    const value = attrEl.attrs["Value"] ?? attrEl.attrs["value"];
    if (name && value !== undefined) {
      result[name] = value;
    }
  }
  return result;
}

function parseSegmentElement(
  segEl: { attrs: Record<string, string>; body: string },
  systemId?: string,
): DexpiPipingNetworkSegment {
  const connEl = extractXmlElements(segEl.body, "Connection")[0];
  const segment: DexpiPipingNetworkSegment = {
    id: segEl.attrs["ID"] ?? segEl.attrs["id"] ?? "",
    componentClass: segEl.attrs["ComponentClass"] ?? "PipingNetworkSegment",
  };

  const tagName = segEl.attrs["TagName"];
  if (tagName) segment.tagName = tagName;
  if (systemId) segment.systemId = systemId;

  const fromId = connEl?.attrs["FromID"] ?? segEl.attrs["FromID"];
  const toId = connEl?.attrs["ToID"] ?? segEl.attrs["ToID"];
  const fromNode = connEl?.attrs["FromNode"] ?? segEl.attrs["FromNode"];
  const toNode = connEl?.attrs["ToNode"] ?? segEl.attrs["ToNode"];

  if (fromId) segment.fromId = fromId;
  if (toId) segment.toId = toId;
  if (fromNode) segment.fromNode = fromNode;
  if (toNode) segment.toNode = toNode;

  return segment;
}

/**
 * Parse a DEXPI / Proteus XML P&ID document (`<PlantModel>`) into a `DexpiPidModel`.
 */
export function parseDexpiPid(xml: string): DexpiPidModel {
  const plantInfoEl = extractXmlElements(xml, "PlantInformation")[0];
  const schemaVersion = plantInfoEl?.attrs["SchemaVersion"];
  const originatingSystem = plantInfoEl?.attrs["OriginatingSystem"];

  const equipment: DexpiEquipment[] = extractXmlElements(xml, "Equipment").map((eqEl) => {
    const nozzles: DexpiNozzle[] = extractXmlElements(eqEl.body, "Nozzle").map((nozEl) => {
      const nozAttrs = parseGenericAttributes(nozEl.body);
      const nominalDiameter =
        nozEl.attrs["NominalDiameter"] ?? nozAttrs["NominalDiameter"] ?? nozAttrs["NominalDiameterStandard"];
      const nozzle: DexpiNozzle = {
        id: nozEl.attrs["ID"] ?? nozEl.attrs["id"] ?? "",
        componentClass: nozEl.attrs["ComponentClass"] ?? "Nozzle",
      };
      if (nozEl.attrs["TagName"]) nozzle.tagName = nozEl.attrs["TagName"];
      if (nozEl.attrs["ComponentClassURI"]) nozzle.componentClassUri = nozEl.attrs["ComponentClassURI"];
      if (nominalDiameter) nozzle.nominalDiameter = nominalDiameter;
      return nozzle;
    });

    const eqBodyWithoutNozzles = stripXmlElements(eqEl.body, ["Nozzle"]);
    const eqGenericAttrs = parseGenericAttributes(eqBodyWithoutNozzles);

    const item: DexpiEquipment = {
      id: eqEl.attrs["ID"] ?? eqEl.attrs["id"] ?? "",
      tagName: eqEl.attrs["TagName"] ?? "",
      componentClass: eqEl.attrs["ComponentClass"] ?? "Equipment",
      nozzles,
    };
    if (eqEl.attrs["ComponentClassURI"]) item.componentClassUri = eqEl.attrs["ComponentClassURI"];
    if (Object.keys(eqGenericAttrs).length > 0) item.attributes = eqGenericAttrs;
    return item;
  });

  const pipingNetworkSegments: DexpiPipingNetworkSegment[] = [];
  for (const sysEl of extractXmlElements(xml, "PipingNetworkSystem")) {
    const sysId = sysEl.attrs["ID"] ?? sysEl.attrs["id"];
    for (const segEl of extractXmlElements(sysEl.body, "PipingNetworkSegment")) {
      pipingNetworkSegments.push(parseSegmentElement(segEl, sysId));
    }
  }

  const xmlWithoutSystems = stripXmlElements(xml, ["PipingNetworkSystem"]);
  for (const segEl of extractXmlElements(xmlWithoutSystems, "PipingNetworkSegment")) {
    pipingNetworkSegments.push(parseSegmentElement(segEl));
  }

  const instrumentationFunctions: DexpiInstrumentationFunction[] = extractXmlElements(
    xml,
    "ProcessInstrumentationFunction",
  ).map((instEl) => {
    const genericAttrs = parseGenericAttributes(instEl.body);
    const assocEl = extractXmlElements(instEl.body, "Association")[0];
    const fn: DexpiInstrumentationFunction = {
      id: instEl.attrs["ID"] ?? instEl.attrs["id"] ?? "",
      tagName: instEl.attrs["TagName"] ?? "",
      componentClass: instEl.attrs["ComponentClass"] ?? "ProcessInstrumentationFunction",
    };
    if (instEl.attrs["ComponentClassURI"]) fn.componentClassUri = instEl.attrs["ComponentClassURI"];
    const pv = instEl.attrs["ProcessVariable"] ?? genericAttrs["ProcessVariable"];
    if (pv) fn.processVariable = pv;
    const targetId = assocEl?.attrs["ItemID"] ?? instEl.attrs["TargetID"] ?? instEl.attrs["EquipmentID"];
    if (targetId) fn.targetId = targetId;
    return fn;
  });

  return {
    schemaVersion,
    originatingSystem,
    equipment,
    pipingNetworkSegments,
    instrumentationFunctions,
  };
}

/**
 * Export a `DexpiPidModel` to DEXPI / Proteus XML (`<PlantModel>`).
 */
export function exportDexpiPid(model: DexpiPidModel): string {
  const schemaVersion = model.schemaVersion ?? "4.0.1";
  const originatingSystem = model.originatingSystem ?? "ModelScript";
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<PlantModel>",
    `  <PlantInformation SchemaVersion="${escapeXml(schemaVersion)}" OriginatingSystem="${escapeXml(originatingSystem)}"/>`,
  ];

  for (const eq of model.equipment) {
    const eqAttrs = [
      `ID="${escapeXml(eq.id)}"`,
      `TagName="${escapeXml(eq.tagName)}"`,
      `ComponentClass="${escapeXml(eq.componentClass)}"`,
    ];
    if (eq.componentClassUri) {
      eqAttrs.push(`ComponentClassURI="${escapeXml(eq.componentClassUri)}"`);
    }

    const hasChildren = eq.nozzles.length > 0 || (eq.attributes && Object.keys(eq.attributes).length > 0);
    if (!hasChildren) {
      lines.push(`  <Equipment ${eqAttrs.join(" ")}/>`);
      continue;
    }

    lines.push(`  <Equipment ${eqAttrs.join(" ")}>`);
    if (eq.attributes && Object.keys(eq.attributes).length > 0) {
      lines.push('    <GenericAttributes Number="' + Object.keys(eq.attributes).length + '">');
      for (const [k, v] of Object.entries(eq.attributes)) {
        lines.push(`      <GenericAttribute Name="${escapeXml(k)}" Value="${escapeXml(v)}"/>`);
      }
      lines.push("    </GenericAttributes>");
    }

    for (const noz of eq.nozzles) {
      const nozAttrs = [`ID="${escapeXml(noz.id)}"`, `ComponentClass="${escapeXml(noz.componentClass)}"`];
      if (noz.tagName) nozAttrs.push(`TagName="${escapeXml(noz.tagName)}"`);
      if (noz.componentClassUri) nozAttrs.push(`ComponentClassURI="${escapeXml(noz.componentClassUri)}"`);
      if (noz.nominalDiameter) nozAttrs.push(`NominalDiameter="${escapeXml(noz.nominalDiameter)}"`);
      lines.push(`    <Nozzle ${nozAttrs.join(" ")}/>`);
    }
    lines.push("  </Equipment>");
  }

  const bySystem = new Map<string, DexpiPipingNetworkSegment[]>();
  const standaloneSegments: DexpiPipingNetworkSegment[] = [];
  for (const seg of model.pipingNetworkSegments) {
    if (seg.systemId) {
      const list = bySystem.get(seg.systemId) ?? [];
      list.push(seg);
      bySystem.set(seg.systemId, list);
    } else {
      standaloneSegments.push(seg);
    }
  }

  const writeSegment = (seg: DexpiPipingNetworkSegment, indent: string) => {
    const attrs = [`ID="${escapeXml(seg.id)}"`, `ComponentClass="${escapeXml(seg.componentClass)}"`];
    if (seg.tagName) attrs.push(`TagName="${escapeXml(seg.tagName)}"`);
    const hasConn = Boolean(seg.fromId || seg.toId || seg.fromNode || seg.toNode);
    if (!hasConn) {
      lines.push(`${indent}<PipingNetworkSegment ${attrs.join(" ")}/>`);
      return;
    }
    lines.push(`${indent}<PipingNetworkSegment ${attrs.join(" ")}>`);
    const connAttrs: string[] = [];
    if (seg.fromId) connAttrs.push(`FromID="${escapeXml(seg.fromId)}"`);
    if (seg.toId) connAttrs.push(`ToID="${escapeXml(seg.toId)}"`);
    if (seg.fromNode) connAttrs.push(`FromNode="${escapeXml(seg.fromNode)}"`);
    if (seg.toNode) connAttrs.push(`ToNode="${escapeXml(seg.toNode)}"`);
    lines.push(`${indent}  <Connection ${connAttrs.join(" ")}/>`);
    lines.push(`${indent}</PipingNetworkSegment>`);
  };

  for (const [sysId, segs] of bySystem.entries()) {
    lines.push(`  <PipingNetworkSystem ID="${escapeXml(sysId)}" ComponentClass="PipingNetworkSystem">`);
    for (const seg of segs) {
      writeSegment(seg, "    ");
    }
    lines.push("  </PipingNetworkSystem>");
  }
  for (const seg of standaloneSegments) {
    writeSegment(seg, "  ");
  }

  for (const inst of model.instrumentationFunctions) {
    const attrs = [
      `ID="${escapeXml(inst.id)}"`,
      `TagName="${escapeXml(inst.tagName)}"`,
      `ComponentClass="${escapeXml(inst.componentClass)}"`,
    ];
    if (inst.componentClassUri) attrs.push(`ComponentClassURI="${escapeXml(inst.componentClassUri)}"`);
    if (inst.processVariable) attrs.push(`ProcessVariable="${escapeXml(inst.processVariable)}"`);
    if (!inst.targetId) {
      lines.push(`  <ProcessInstrumentationFunction ${attrs.join(" ")}/>`);
    } else {
      lines.push(`  <ProcessInstrumentationFunction ${attrs.join(" ")}>`);
      lines.push(`    <Association Type="measures" ItemID="${escapeXml(inst.targetId)}"/>`);
      lines.push("  </ProcessInstrumentationFunction>");
    }
  }

  lines.push("</PlantModel>");
  return lines.join("\n");
}

// ── ISA-88 / BatchML Master Recipe ──────────────────────────────────

export interface BatchEquipmentRequirement {
  id: string;
  equipmentClassId: string;
  description?: string | undefined;
}

export interface BatchTransition {
  id: string;
  fromId: string;
  toId: string;
  condition?: string | undefined;
}

export interface BatchPhase {
  id: string;
  name?: string | undefined;
  description?: string | undefined;
  equipmentClassId?: string | undefined;
  isStart?: boolean | undefined;
  isEnd?: boolean | undefined;
}

export interface BatchOperation {
  id: string;
  name?: string | undefined;
  description?: string | undefined;
  equipmentClassId?: string | undefined;
  phases: BatchPhase[];
  transitions: BatchTransition[];
  isStart?: boolean | undefined;
  isEnd?: boolean | undefined;
}

export interface BatchUnitProcedure {
  id: string;
  name?: string | undefined;
  description?: string | undefined;
  equipmentClassId?: string | undefined;
  operations: BatchOperation[];
  transitions: BatchTransition[];
  isStart?: boolean | undefined;
  isEnd?: boolean | undefined;
}

export interface BatchMasterRecipe {
  id: string;
  version?: string | undefined;
  description?: string | undefined;
  equipmentRequirements: BatchEquipmentRequirement[];
  availableEquipmentClasses?: readonly string[] | undefined;
  unitProcedures: BatchUnitProcedure[];
  transitions: BatchTransition[];
}

export interface BatchRecipeValidationOptions {
  knownEquipmentClasses?: readonly string[] | undefined;
}

export interface BatchRecipeValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  elementId?: string | undefined;
}

export interface BatchRecipeValidationResult {
  valid: boolean;
  issues: BatchRecipeValidationIssue[];
}

function parseBoolFlag(val: string | undefined): boolean | undefined {
  if (val === undefined) return undefined;
  const norm = val.trim().toLowerCase();
  if (norm === "true" || norm === "1") return true;
  if (norm === "false" || norm === "0") return false;
  return undefined;
}

function parseTransitions(xmlScope: string): BatchTransition[] {
  const transitions: BatchTransition[] = [];

  for (const tr of extractXmlElements(xmlScope, "Transition")) {
    const id = tr.attrs["ID"] ?? tr.attrs["id"] ?? extractFirstElementText(tr.body, "ID") ?? "";
    const fromId =
      tr.attrs["FromID"] ??
      tr.attrs["fromId"] ??
      extractFirstElementText(tr.body, "FromID") ??
      extractFirstElementText(tr.body, "FromStepID") ??
      extractFirstElementText(tr.body, "FromRecipeElementID") ??
      "";
    const toId =
      tr.attrs["ToID"] ??
      tr.attrs["toId"] ??
      extractFirstElementText(tr.body, "ToID") ??
      extractFirstElementText(tr.body, "ToStepID") ??
      extractFirstElementText(tr.body, "ToRecipeElementID") ??
      "";
    const condition = tr.attrs["Condition"] ?? extractFirstElementText(tr.body, "Condition");

    const item: BatchTransition = { id, fromId, toId };
    if (condition !== undefined && condition !== "") item.condition = condition;
    transitions.push(item);
  }

  for (const link of extractXmlElements(xmlScope, "Link")) {
    const id = link.attrs["ID"] ?? link.attrs["id"] ?? extractFirstElementText(link.body, "ID") ?? "";
    const fromId =
      link.attrs["FromID"] ??
      link.attrs["fromId"] ??
      extractFirstElementText(link.body, "FromID") ??
      extractFirstElementText(link.body, "FromRecipeElementID") ??
      "";
    const toId =
      link.attrs["ToID"] ??
      link.attrs["toId"] ??
      extractFirstElementText(link.body, "ToID") ??
      extractFirstElementText(link.body, "ToRecipeElementID") ??
      "";
    const condition = link.attrs["Condition"] ?? extractFirstElementText(link.body, "Condition");
    const item: BatchTransition = { id, fromId, toId };
    if (condition !== undefined && condition !== "") item.condition = condition;
    transitions.push(item);
  }

  return transitions;
}

function readStepFields(el: { attrs: Record<string, string>; body: string }, childTagsToStrip: readonly string[]) {
  const shallowBody = childTagsToStrip.length > 0 ? stripXmlElements(el.body, childTagsToStrip) : el.body;
  const id = el.attrs["ID"] ?? el.attrs["id"] ?? extractFirstElementText(shallowBody, "ID") ?? "";
  const name = el.attrs["Name"] ?? el.attrs["name"] ?? extractFirstElementText(shallowBody, "Name");
  const description = el.attrs["Description"] ?? extractFirstElementText(shallowBody, "Description");
  const equipmentClassId =
    el.attrs["EquipmentClassID"] ??
    el.attrs["equipmentClassId"] ??
    extractFirstElementText(shallowBody, "EquipmentClassID") ??
    extractFirstElementText(shallowBody, "EquipmentRequirementID");
  const isStart = parseBoolFlag(
    el.attrs["isStart"] ?? el.attrs["IsStart"] ?? extractFirstElementText(shallowBody, "IsStart"),
  );
  const isEnd = parseBoolFlag(el.attrs["isEnd"] ?? el.attrs["IsEnd"] ?? extractFirstElementText(shallowBody, "IsEnd"));

  return { shallowBody, id, name, description, equipmentClassId, isStart, isEnd };
}

/**
 * Parse an ISA-88 / BatchML `<MasterRecipe>` XML document into a `BatchMasterRecipe`.
 */
export function parseBatchMlRecipe(xml: string): BatchMasterRecipe {
  const recipeEl = extractXmlElements(xml, "MasterRecipe")[0];
  const rootBody = recipeEl ? recipeEl.body : xml;
  const rootAttrs = recipeEl ? recipeEl.attrs : {};

  const recipeHeaderScope = stripXmlElements(rootBody, ["UnitProcedure", "EquipmentRequirement"]);
  const id = rootAttrs["ID"] ?? rootAttrs["id"] ?? extractFirstElementText(recipeHeaderScope, "ID") ?? "MasterRecipe";
  const version = rootAttrs["Version"] ?? extractFirstElementText(recipeHeaderScope, "Version");
  const description = rootAttrs["Description"] ?? extractFirstElementText(recipeHeaderScope, "Description");

  const equipmentRequirements: BatchEquipmentRequirement[] = extractXmlElements(rootBody, "EquipmentRequirement").map(
    (reqEl) => {
      const reqId = reqEl.attrs["ID"] ?? extractFirstElementText(reqEl.body, "ID") ?? "";
      const eqClassId =
        reqEl.attrs["EquipmentClassID"] ??
        extractFirstElementText(reqEl.body, "EquipmentClassID") ??
        extractFirstElementText(reqEl.body, "ClassID") ??
        "";
      const reqDesc = reqEl.attrs["Description"] ?? extractFirstElementText(reqEl.body, "Description");
      const req: BatchEquipmentRequirement = { id: reqId, equipmentClassId: eqClassId };
      if (reqDesc) req.description = reqDesc;
      return req;
    },
  );

  const availableEquipmentClasses = extractXmlElements(rootBody, "AvailableEquipmentClass")
    .map((el) => el.attrs["ID"] ?? el.body.trim())
    .filter((s) => s.length > 0);

  const unitProcedures: BatchUnitProcedure[] = extractXmlElements(rootBody, "UnitProcedure").map((upEl) => {
    const upFields = readStepFields(upEl, ["Operation", "Transition", "Link"]);
    const operations: BatchOperation[] = extractXmlElements(upEl.body, "Operation").map((opEl) => {
      const opFields = readStepFields(opEl, ["Phase", "Transition", "Link"]);
      const phases: BatchPhase[] = extractXmlElements(opEl.body, "Phase").map((phEl) => {
        const phFields = readStepFields(phEl, []);
        const phase: BatchPhase = { id: phFields.id };
        if (phFields.name) phase.name = phFields.name;
        if (phFields.description) phase.description = phFields.description;
        if (phFields.equipmentClassId) phase.equipmentClassId = phFields.equipmentClassId;
        if (phFields.isStart !== undefined) phase.isStart = phFields.isStart;
        if (phFields.isEnd !== undefined) phase.isEnd = phFields.isEnd;
        return phase;
      });

      const opScopeWithoutPhases = stripXmlElements(opEl.body, ["Phase"]);
      const op: BatchOperation = {
        id: opFields.id,
        phases,
        transitions: parseTransitions(opScopeWithoutPhases),
      };
      if (opFields.name) op.name = opFields.name;
      if (opFields.description) op.description = opFields.description;
      if (opFields.equipmentClassId) op.equipmentClassId = opFields.equipmentClassId;
      if (opFields.isStart !== undefined) op.isStart = opFields.isStart;
      if (opFields.isEnd !== undefined) op.isEnd = opFields.isEnd;
      return op;
    });

    const upScopeWithoutOps = stripXmlElements(upEl.body, ["Operation"]);
    const up: BatchUnitProcedure = {
      id: upFields.id,
      operations,
      transitions: parseTransitions(upScopeWithoutOps),
    };
    if (upFields.name) up.name = upFields.name;
    if (upFields.description) up.description = upFields.description;
    if (upFields.equipmentClassId) up.equipmentClassId = upFields.equipmentClassId;
    if (upFields.isStart !== undefined) up.isStart = upFields.isStart;
    if (upFields.isEnd !== undefined) up.isEnd = upFields.isEnd;
    return up;
  });

  const recipeScopeWithoutUps = stripXmlElements(rootBody, ["UnitProcedure"]);
  const transitions = parseTransitions(recipeScopeWithoutUps);

  const recipe: BatchMasterRecipe = {
    id,
    equipmentRequirements,
    unitProcedures,
    transitions,
  };
  if (version) recipe.version = version;
  if (description) recipe.description = description;
  if (availableEquipmentClasses.length > 0) recipe.availableEquipmentClasses = availableEquipmentClasses;
  return recipe;
}

interface ScopeStep {
  id: string;
  isStart?: boolean | undefined;
}

function validateScopeReachability(
  scopeLabel: string,
  steps: readonly ScopeStep[],
  transitions: readonly BatchTransition[],
  allStepIds: ReadonlySet<string>,
  issues: BatchRecipeValidationIssue[],
): void {
  if (steps.length === 0) return;

  const stepIds = new Set<string>();
  for (const step of steps) {
    if (step.id) stepIds.add(step.id);
  }

  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const id of stepIds) {
    adj.set(id, []);
    inDegree.set(id, 0);
  }

  for (const tr of transitions) {
    if (!tr.fromId.trim() || !allStepIds.has(tr.fromId)) {
      issues.push({
        severity: "error",
        code: "BATCH_INVALID_TRANSITION_SOURCE",
        elementId: tr.id,
        message: `Transition '${tr.id}' in ${scopeLabel} references unknown fromId '${tr.fromId}'.`,
      });
    }
    if (!tr.toId.trim() || !allStepIds.has(tr.toId)) {
      issues.push({
        severity: "error",
        code: "BATCH_INVALID_TRANSITION_TARGET",
        elementId: tr.id,
        message: `Transition '${tr.id}' in ${scopeLabel} references unknown toId '${tr.toId}'.`,
      });
    }
    if (stepIds.has(tr.fromId) && stepIds.has(tr.toId)) {
      adj.get(tr.fromId)?.push(tr.toId);
      inDegree.set(tr.toId, (inDegree.get(tr.toId) ?? 0) + 1);
    }
  }

  const explicitStarts = steps.filter((s) => s.isStart === true && s.id).map((s) => s.id);
  let seeds: string[];
  if (explicitStarts.length > 0) {
    seeds = explicitStarts;
  } else {
    const zeroIn = steps.filter((s) => s.id && (inDegree.get(s.id) ?? 0) === 0).map((s) => s.id);
    if (zeroIn.length === 1) {
      seeds = zeroIn;
    } else if (steps[0]?.id) {
      seeds = [steps[0].id];
    } else {
      seeds = [];
    }
  }

  const visited = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    for (const next of adj.get(current) ?? []) {
      if (!visited.has(next)) {
        queue.push(next);
      }
    }
  }

  for (const step of steps) {
    if (step.id && !visited.has(step.id)) {
      issues.push({
        severity: "error",
        code: "BATCH_UNREACHABLE_STEP",
        elementId: step.id,
        message: `Step '${step.id}' in ${scopeLabel} is unreachable from the initial step.`,
      });
    }
  }
}

/**
 * Validate an ISA-88 / BatchML Master Recipe for unique IDs, step reachability,
 * transition endpoint integrity, and equipment class references.
 */
export function validateBatchRecipe(
  recipe: BatchMasterRecipe,
  options?: BatchRecipeValidationOptions,
): BatchRecipeValidationResult {
  const issues: BatchRecipeValidationIssue[] = [];

  if (!recipe.id.trim()) {
    issues.push({
      severity: "error",
      code: "BATCH_EMPTY_RECIPE_ID",
      message: "MasterRecipe must have a non-empty ID.",
    });
  }

  const seenStepIds = new Set<string>();
  const seenTransitionIds = new Set<string>();
  const seenReqIds = new Set<string>();

  const registerStepId = (id: string, kind: string) => {
    if (!id.trim()) {
      issues.push({
        severity: "error",
        code: "BATCH_EMPTY_STEP_ID",
        message: `${kind} is missing a required ID.`,
      });
      return;
    }
    if (seenStepIds.has(id)) {
      issues.push({
        severity: "error",
        code: "BATCH_DUPLICATE_STEP_ID",
        elementId: id,
        message: `Duplicate procedural step ID '${id}'.`,
      });
    } else {
      seenStepIds.add(id);
    }
  };

  const registerTransitionIds = (transitions: readonly BatchTransition[]) => {
    for (const tr of transitions) {
      if (!tr.id.trim()) {
        issues.push({
          severity: "error",
          code: "BATCH_EMPTY_TRANSITION_ID",
          message: "Transition is missing a required ID.",
        });
        continue;
      }
      if (seenTransitionIds.has(tr.id)) {
        issues.push({
          severity: "error",
          code: "BATCH_DUPLICATE_TRANSITION_ID",
          elementId: tr.id,
          message: `Duplicate transition ID '${tr.id}'.`,
        });
      } else {
        seenTransitionIds.add(tr.id);
      }
    }
  };

  for (const req of recipe.equipmentRequirements) {
    if (!req.id.trim()) {
      issues.push({
        severity: "error",
        code: "BATCH_EMPTY_EQUIPMENT_REQ_ID",
        message: "EquipmentRequirement is missing a required ID.",
      });
    } else if (seenReqIds.has(req.id)) {
      issues.push({
        severity: "error",
        code: "BATCH_DUPLICATE_EQUIPMENT_REQ_ID",
        elementId: req.id,
        message: `Duplicate EquipmentRequirement ID '${req.id}'.`,
      });
    } else {
      seenReqIds.add(req.id);
    }
  }

  registerTransitionIds(recipe.transitions);
  for (const up of recipe.unitProcedures) {
    registerStepId(up.id, "UnitProcedure");
    registerTransitionIds(up.transitions);
    for (const op of up.operations) {
      registerStepId(op.id, "Operation");
      registerTransitionIds(op.transitions);
      for (const phase of op.phases) {
        registerStepId(phase.id, "Phase");
      }
    }
  }

  // Reachability at each level of the ISA-88 hierarchy
  validateScopeReachability(
    `MasterRecipe '${recipe.id}'`,
    recipe.unitProcedures,
    recipe.transitions,
    seenStepIds,
    issues,
  );

  for (const up of recipe.unitProcedures) {
    validateScopeReachability(`UnitProcedure '${up.id}'`, up.operations, up.transitions, seenStepIds, issues);
    for (const op of up.operations) {
      validateScopeReachability(`Operation '${op.id}'`, op.phases, op.transitions, seenStepIds, issues);
    }
  }

  // Equipment class reference checks
  const knownExternalClasses = new Set<string>([
    ...(recipe.availableEquipmentClasses ?? []),
    ...(options?.knownEquipmentClasses ?? []),
  ]);
  const declaredReqClasses = new Set<string>(
    recipe.equipmentRequirements.map((r) => r.equipmentClassId).filter((s) => s.trim().length > 0),
  );

  if (knownExternalClasses.size > 0) {
    for (const req of recipe.equipmentRequirements) {
      if (req.equipmentClassId.trim() && !knownExternalClasses.has(req.equipmentClassId)) {
        issues.push({
          severity: "error",
          code: "BATCH_UNKNOWN_EQUIPMENT_CLASS",
          elementId: req.id,
          message: `EquipmentRequirement '${req.id}' references unknown equipment class '${req.equipmentClassId}'.`,
        });
      }
    }
  }

  const allowedStepClasses = new Set<string>([...knownExternalClasses, ...declaredReqClasses]);
  const shouldCheckStepEquipmentClass = knownExternalClasses.size > 0 || recipe.equipmentRequirements.length > 0;

  if (shouldCheckStepEquipmentClass) {
    const checkStepEqClass = (stepId: string, eqClassId: string | undefined) => {
      if (!eqClassId) return;
      if (!allowedStepClasses.has(eqClassId)) {
        issues.push({
          severity: "error",
          code: "BATCH_UNKNOWN_EQUIPMENT_CLASS",
          elementId: stepId,
          message: `Step '${stepId}' references undeclared equipment class '${eqClassId}'.`,
        });
      }
    };

    for (const up of recipe.unitProcedures) {
      checkStepEqClass(up.id, up.equipmentClassId);
      for (const op of up.operations) {
        checkStepEqClass(op.id, op.equipmentClassId);
        for (const phase of op.phases) {
          checkStepEqClass(phase.id, phase.equipmentClassId);
        }
      }
    }
  }

  return {
    valid: issues.every((i) => i.severity !== "error"),
    issues,
  };
}
