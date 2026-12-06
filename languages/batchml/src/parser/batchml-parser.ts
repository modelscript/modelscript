// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/batchml — Zero-Regex ISA-88 / BatchML Master Recipe Parser.
 *
 * Parses B2MML / BatchML <BatchInformation> and <MasterRecipe> documents into
 * typed BatchmlMasterRecipe, BatchmlStep, BatchmlTransition, BatchmlRecipeElement,
 * and BatchmlEquipmentRequirement AST structures.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument, type XmlElement } from "@modelscript/dsl/xml";
import type {
  BatchmlDocument,
  BatchmlEquipmentRequirement,
  BatchmlMasterRecipe,
  BatchmlParameter,
  BatchmlRange,
  BatchmlRecipeElement,
  BatchmlStep,
  BatchmlTransition,
} from "../types.js";

function localName(tag: string): string {
  const idx = tag.indexOf(":");
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function getAttr(elem: XmlElement, name: string): string | undefined {
  const target = name.toLowerCase();
  const a = elem.attributes.find((attr) => localName(attr.name).toLowerCase() === target);
  return a?.value;
}

function findChild(elem: XmlElement, name: string): XmlElement | undefined {
  const target = name.toLowerCase();
  return elem.children.find((c) => localName(c.name).toLowerCase() === target);
}

function findChildren(elem: XmlElement, name: string): XmlElement[] {
  const target = name.toLowerCase();
  return elem.children.filter((c) => localName(c.name).toLowerCase() === target);
}

function getFieldText(elem: XmlElement, fieldName: string): string | undefined {
  const attrVal = getAttr(elem, fieldName);
  if (attrVal !== undefined && attrVal.trim() !== "") return attrVal.trim();
  const child = findChild(elem, fieldName);
  if (!child) return undefined;
  const txt = child.text?.trim();
  return txt && txt.length > 0 ? txt : undefined;
}

function getAllFieldTexts(elem: XmlElement, fieldName: string): string[] {
  const results: string[] = [];
  const attrVal = getAttr(elem, fieldName);
  if (attrVal !== undefined && attrVal.trim() !== "") {
    results.push(attrVal.trim());
  }
  for (const child of findChildren(elem, fieldName)) {
    const txt = child.text?.trim();
    if (txt && txt.length > 0) results.push(txt);
  }
  return results;
}

function computeRange(source: string, elem: XmlElement): BatchmlRange {
  let line = 1;
  let col = 1;
  let startLine = 1;
  let startCol = 1;
  let endLine = 1;
  let endCol = 1;

  const start = elem.start;
  const end = elem.end;

  for (let i = 0; i < source.length; i++) {
    if (i === start) {
      startLine = line;
      startCol = col;
    }
    if (i === end) {
      endLine = line;
      endCol = col;
      break;
    }
    if (source.charCodeAt(i) === 10) {
      line++;
      col = 1;
    } else {
      col++;
    }
  }

  return {
    startLine,
    startColumn: startCol,
    endLine: endLine >= startLine ? endLine : startLine,
    endColumn: endCol,
    startOffset: start,
    endOffset: end,
  };
}

function parseParameter(elem: XmlElement, source: string): BatchmlParameter {
  const id = getFieldText(elem, "ID") ?? "";
  const description = getFieldText(elem, "Description");
  const parameterType = getFieldText(elem, "ParameterType");

  let rawValue: string | undefined;
  let unitOfMeasure: string | undefined;
  const valueElem = findChild(elem, "Value");
  if (valueElem) {
    rawValue = getFieldText(valueElem, "ValueString") ?? valueElem.text?.trim();
    unitOfMeasure = getFieldText(valueElem, "UnitOfMeasure");
  } else {
    rawValue = getFieldText(elem, "Value") ?? getAttr(elem, "value");
    unitOfMeasure = getFieldText(elem, "UnitOfMeasure");
  }

  let value: string | number | undefined = rawValue;
  if (rawValue !== undefined && rawValue !== "") {
    const num = Number(rawValue);
    if (Number.isFinite(num)) value = num;
  }

  return {
    id,
    description,
    parameterType,
    value,
    unitOfMeasure,
    range: computeRange(source, elem),
  };
}

function parseEquipmentRequirement(elem: XmlElement, source: string): BatchmlEquipmentRequirement {
  const constraintElem = findChild(elem, "Constraint");
  const constraint = constraintElem
    ? (getFieldText(constraintElem, "Condition") ?? constraintElem.text?.trim())
    : getFieldText(elem, "Constraint");
  return {
    id: getFieldText(elem, "ID") ?? "",
    constraint,
    description: getFieldText(elem, "Description"),
    unitClass: getFieldText(elem, "UnitClass") ?? getFieldText(elem, "EquipmentClassID"),
    range: computeRange(source, elem),
  };
}

function parseStep(elem: XmlElement, source: string): BatchmlStep {
  const durStr = getFieldText(elem, "Duration") ?? getFieldText(elem, "DurationSeconds");
  const durNum = durStr !== undefined ? Number(durStr) : undefined;
  return {
    id: getFieldText(elem, "ID") ?? "",
    recipeElementId: getFieldText(elem, "RecipeElementID"),
    recipeElementType: getFieldText(elem, "RecipeElementType"),
    description: getFieldText(elem, "Description"),
    durationSeconds: durNum !== undefined && Number.isFinite(durNum) ? durNum : undefined,
    equipmentRequirementId: getFieldText(elem, "EquipmentRequirementID"),
    range: computeRange(source, elem),
  };
}

function parseTransition(elem: XmlElement, source: string): BatchmlTransition {
  const fromIds = [...getAllFieldTexts(elem, "FromID"), ...getAllFieldTexts(elem, "FromStepID")];
  const toIds = [...getAllFieldTexts(elem, "ToID"), ...getAllFieldTexts(elem, "ToStepID")];
  return {
    id: getFieldText(elem, "ID") ?? "",
    condition: getFieldText(elem, "Condition"),
    fromIds,
    toIds,
    range: computeRange(source, elem),
  };
}

function parseProcedureLogic(
  elem: XmlElement | undefined,
  source: string,
): { steps: BatchmlStep[]; transitions: BatchmlTransition[] } {
  const steps: BatchmlStep[] = [];
  const transitions: BatchmlTransition[] = [];
  if (!elem) return { steps, transitions };

  for (const s of findChildren(elem, "Step")) {
    steps.push(parseStep(s, source));
  }
  for (const t of findChildren(elem, "Transition")) {
    transitions.push(parseTransition(t, source));
  }
  return { steps, transitions };
}

function parseRecipeElement(elem: XmlElement, source: string): BatchmlRecipeElement {
  const eqReqIds: string[] = [...getAllFieldTexts(elem, "EquipmentRequirementID")];
  for (const er of findChildren(elem, "EquipmentRequirement")) {
    const erId = getFieldText(er, "ID");
    if (erId) eqReqIds.push(erId);
  }

  const parameters: BatchmlParameter[] = [];
  for (const p of findChildren(elem, "Parameter")) {
    parameters.push(parseParameter(p, source));
  }

  const logic = parseProcedureLogic(findChild(elem, "ProcedureLogic"), source);
  const childElements = findChildren(elem, "RecipeElement").map((c) => parseRecipeElement(c, source));

  return {
    id: getFieldText(elem, "ID") ?? "",
    description: getFieldText(elem, "Description"),
    recipeElementType: getFieldText(elem, "RecipeElementType") ?? "Phase",
    equipmentRequirementIds: eqReqIds,
    parameters,
    steps: logic.steps,
    transitions: logic.transitions,
    childElements,
    range: computeRange(source, elem),
  };
}

function parseMasterRecipe(elem: XmlElement, source: string): BatchmlMasterRecipe {
  const headerElem = findChild(elem, "Header");
  const equipmentRequirements: BatchmlEquipmentRequirement[] = [];
  for (const er of findChildren(elem, "EquipmentRequirement")) {
    equipmentRequirements.push(parseEquipmentRequirement(er, source));
  }

  const parameters: BatchmlParameter[] = [];
  const formulaElem = findChild(elem, "Formula");
  if (formulaElem) {
    for (const p of findChildren(formulaElem, "Parameter")) {
      parameters.push(parseParameter(p, source));
    }
  }
  for (const p of findChildren(elem, "Parameter")) {
    parameters.push(parseParameter(p, source));
  }

  const logic = parseProcedureLogic(findChild(elem, "ProcedureLogic"), source);
  const recipeElements = findChildren(elem, "RecipeElement").map((re) => parseRecipeElement(re, source));

  return {
    id: getFieldText(elem, "ID") ?? "MasterRecipe",
    version: getFieldText(elem, "Version"),
    description: getFieldText(elem, "Description"),
    productName: headerElem ? getFieldText(headerElem, "ProductName") : getFieldText(elem, "ProductName"),
    equipmentRequirements,
    parameters,
    steps: logic.steps,
    transitions: logic.transitions,
    recipeElements,
    range: computeRange(source, elem),
  };
}

export interface ParseBatchmlOptions {
  cstTree?: { rootNode?: unknown } | null | undefined;
}

function parseXmlSafely(xmlContent: string, cstTree?: { rootNode?: unknown } | null): XmlDocument {
  let wasmParser: { parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null } | null = null;
  try {
    wasmParser = getOrLoadLanguageWasmParser("batchml", import.meta.url) as unknown as {
      parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null;
    };
  } catch {
    wasmParser = null;
  }
  return parseXmlWithWasmParser(xmlContent, wasmParser as never, cstTree as never);
}

export function parseBatchml(xmlContent: string, sourceFile?: string, options?: ParseBatchmlOptions): BatchmlDocument {
  const xmlDoc = parseXmlSafely(xmlContent, options?.cstTree);
  const root = xmlDoc.root;
  const recipes: BatchmlMasterRecipe[] = [];

  if (root) {
    const rootTag = localName(root.name).toLowerCase();
    if (rootTag === "masterrecipe") {
      recipes.push(parseMasterRecipe(root, xmlContent));
    } else {
      for (const mr of findChildren(root, "MasterRecipe")) {
        recipes.push(parseMasterRecipe(mr, xmlContent));
      }
      const listElem = findChild(root, "MasterRecipes");
      if (listElem) {
        for (const mr of findChildren(listElem, "MasterRecipe")) {
          recipes.push(parseMasterRecipe(mr, xmlContent));
        }
      }
    }
  }

  return {
    recipes,
    sourceFile,
  };
}
