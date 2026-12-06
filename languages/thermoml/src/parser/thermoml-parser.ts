// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/thermoml — Zero-Regex IUPAC ThermoML XML Parser.
 *
 * Uses @modelscript/dsl/xml and the ThermoML WASM GLR parser to parse IUPAC
 * ThermoML <DataReport>, <Citation>, <Compound>, and <PureOrMixtureData>
 * (<Component>, <Property>, <Variable>, <NumValues>, <CombinedUncertainty>).
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument, type XmlElement } from "@modelscript/dsl/xml";
import type {
  ThermoMLCitation,
  ThermoMLComponentRef,
  ThermoMLCompound,
  ThermoMLDataReport,
  ThermoMLDocument,
  ThermoMLNumValues,
  ThermoMLProperty,
  ThermoMLPropertyValue,
  ThermoMLPureOrMixtureData,
  ThermoMLRange,
  ThermoMLUncertainty,
  ThermoMLVariable,
  ThermoMLVariableKind,
  ThermoMLVariableValue,
} from "../types.js";

function localName(tag: string): string {
  const idx = tag.indexOf(":");
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function getAttr(elem: XmlElement, name: string): string | undefined {
  const target = name.toLowerCase();
  const found = elem.attributes.find((attr) => localName(attr.name).toLowerCase() === target);
  return found?.value;
}

function findChild(elem: XmlElement, name: string): XmlElement | undefined {
  const target = name.toLowerCase();
  return elem.children.find((c) => localName(c.name).toLowerCase() === target);
}

function findChildren(elem: XmlElement, name: string): XmlElement[] {
  const target = name.toLowerCase();
  return elem.children.filter((c) => localName(c.name).toLowerCase() === target);
}

function findDescendant(elem: XmlElement, name: string): XmlElement | undefined {
  const target = name.toLowerCase();
  const queue: XmlElement[] = [...elem.children];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (localName(cur.name).toLowerCase() === target) return cur;
    for (const ch of cur.children) queue.push(ch);
  }
  return undefined;
}

function getTextField(elem: XmlElement, name: string): string | undefined {
  const attr = getAttr(elem, name);
  if (attr !== undefined && attr.trim() !== "") return attr.trim();
  const child = findChild(elem, name);
  if (child && child.text.trim() !== "") return child.text.trim();
  return undefined;
}

function getNumField(elem: XmlElement, name: string): number | undefined {
  const raw = getTextField(elem, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function getOrgNum(elem: XmlElement): number | undefined {
  const regNum = findChild(elem, "RegNum");
  if (regNum) {
    const n = getNumField(regNum, "nOrgNum");
    if (n !== undefined) return n;
  }
  return getNumField(elem, "nOrgNum");
}

function computeRange(source: string, elem: XmlElement): ThermoMLRange {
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

function parseUncertainty(elem: XmlElement, source: string): ThermoMLUncertainty {
  return {
    assessNum: getNumField(elem, "nCombUncertAssessNum"),
    evaluator: getTextField(elem, "sCombUncertEvaluator"),
    evalMethod: getTextField(elem, "eCombUncertEvalMethod"),
    confidenceLevel: getNumField(elem, "nCombUncertLevOfConfid"),
    expandedUncertainty: getNumField(elem, "nCombExpandUncertValue") ?? getNumField(elem, "nPropUncertainty"),
    standardUncertainty: getNumField(elem, "nCombStdUncertValue"),
    range: computeRange(source, elem),
  };
}

function parseCompound(elem: XmlElement, source: string): ThermoMLCompound {
  const commonNames = findChildren(elem, "sCommonName")
    .map((c) => c.text.trim())
    .filter((s) => s.length > 0);

  return {
    orgNum: getOrgNum(elem) ?? 0,
    commonNames,
    formula: getTextField(elem, "sFormulaMolec"),
    standardInChI: getTextField(elem, "sStandardInChI"),
    standardInChIKey: getTextField(elem, "sStandardInChIKey"),
    casrn: getTextField(elem, "sCASRN") ?? getTextField(elem, "nCASRN"),
    range: computeRange(source, elem),
  };
}

function parseProperty(elem: XmlElement, source: string): ThermoMLProperty {
  const propNumber = getNumField(elem, "nPropNumber") ?? 0;
  const methodId = findChild(elem, "Property-MethodID");
  const propGroupElem = methodId ? findChild(methodId, "PropertyGroup") : findChild(elem, "PropertyGroup");

  let propGroup: string | undefined;
  let propName = "";

  if (propGroupElem && propGroupElem.children.length > 0) {
    const groupChild = propGroupElem.children[0]!;
    propGroup = localName(groupChild.name);
    const nameElem = findDescendant(groupChild, "ePropName") ?? findDescendant(groupChild, "sPropName");
    if (nameElem && nameElem.text.trim() !== "") {
      propName = nameElem.text.trim();
    }
  }
  if (!propName) {
    const fallback = findDescendant(elem, "ePropName") ?? findDescendant(elem, "sPropName");
    if (fallback && fallback.text.trim() !== "") {
      propName = fallback.text.trim();
    } else {
      propName = getTextField(elem, "PropName") ?? `Property_${propNumber}`;
    }
  }

  const phaseElem = findChild(elem, "PropPhaseID");
  const phase = phaseElem ? getTextField(phaseElem, "ePropPhase") : undefined;

  const uncertElem = findChild(elem, "CombinedUncertainty");
  const combinedUncertainty = uncertElem ? parseUncertainty(uncertElem, source) : undefined;

  return {
    propNumber,
    propGroup,
    propName,
    phase,
    combinedUncertainty,
    range: computeRange(source, elem),
  };
}

function classifyVariableKind(tagName: string, varName: string): ThermoMLVariableKind {
  const combined = `${tagName} ${varName}`.toLowerCase();
  if (combined.includes("temperature")) return "temperature";
  if (combined.includes("pressure")) return "pressure";
  if (combined.includes("mole fraction") || combined.includes("molefraction")) return "mole-fraction";
  if (combined.includes("mass fraction") || combined.includes("massfraction")) return "mass-fraction";
  return "other";
}

function parseVariable(elem: XmlElement, source: string): ThermoMLVariable {
  const varNumber = getNumField(elem, "nVarNumber") ?? 0;
  const varId = findChild(elem, "VariableID");
  const varType = varId ? findChild(varId, "VariableType") : findChild(elem, "VariableType");

  let varTag = "";
  let varName = "";
  if (varType && varType.children.length > 0) {
    const leaf = varType.children[0]!;
    varTag = localName(leaf.name);
    varName = leaf.text.trim();
  }
  if (!varName) {
    varName = getTextField(elem, "VarName") ?? (varTag || `Variable_${varNumber}`);
  }

  const componentOrgNum = varId ? getOrgNum(varId) : getOrgNum(elem);
  const phaseElem = findChild(elem, "VarPhaseID");
  const phase = phaseElem ? getTextField(phaseElem, "eVarPhase") : undefined;

  return {
    varNumber,
    varName,
    varKind: classifyVariableKind(varTag, varName),
    phase,
    componentOrgNum,
    range: computeRange(source, elem),
  };
}

function parseNumValues(elem: XmlElement, source: string): ThermoMLNumValues {
  const variableValues: ThermoMLVariableValue[] = [];
  for (const vv of findChildren(elem, "VariableValue")) {
    const varNumber = getNumField(vv, "nVarNumber") ?? 0;
    const value = getNumField(vv, "nVarValue");
    if (value !== undefined) {
      variableValues.push({
        varNumber,
        value,
        digits: getNumField(vv, "nVarDigits"),
        range: computeRange(source, vv),
      });
    }
  }

  const propertyValues: ThermoMLPropertyValue[] = [];
  for (const pv of findChildren(elem, "PropertyValue")) {
    const propNumber = getNumField(pv, "nPropNumber") ?? 0;
    const value = getNumField(pv, "nPropValue");
    if (value !== undefined) {
      const uncertElem = findChild(pv, "CombinedUncertainty");
      const uncertainty =
        (uncertElem
          ? (getNumField(uncertElem, "nCombExpandUncertValue") ?? getNumField(uncertElem, "nCombStdUncertValue"))
          : undefined) ?? getNumField(pv, "nPropUncertainty");
      const uncertaintyAssessNum = uncertElem ? getNumField(uncertElem, "nCombUncertAssessNum") : undefined;
      propertyValues.push({
        propNumber,
        value,
        digits: getNumField(pv, "nPropDigits"),
        uncertainty,
        uncertaintyAssessNum,
        range: computeRange(source, pv),
      });
    }
  }

  return {
    variableValues,
    propertyValues,
    range: computeRange(source, elem),
  };
}

function parsePureOrMixtureData(elem: XmlElement, index: number, source: string): ThermoMLPureOrMixtureData {
  const dataNumber = getNumField(elem, "nPureOrMixtureDataNumber") ?? index + 1;

  const components: ThermoMLComponentRef[] = [];
  for (const comp of findChildren(elem, "Component")) {
    components.push({
      orgNum: getOrgNum(comp) ?? 0,
      sampleNumber: getNumField(comp, "nSampleNm"),
      range: computeRange(source, comp),
    });
  }

  const properties: ThermoMLProperty[] = findChildren(elem, "Property").map((p) => parseProperty(p, source));
  const variables: ThermoMLVariable[] = findChildren(elem, "Variable").map((v) => parseVariable(v, source));
  const numValues: ThermoMLNumValues[] = findChildren(elem, "NumValues").map((nv) => parseNumValues(nv, source));

  return {
    dataNumber,
    components,
    properties,
    variables,
    numValues,
    range: computeRange(source, elem),
  };
}

export interface ParseThermoMLOptions {
  cstTree?: { rootNode?: unknown } | null | undefined;
}

function parseXmlSafely(xmlContent: string, cstTree?: { rootNode?: unknown } | null): XmlDocument {
  let wasmParser: { parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null } | null = null;
  try {
    wasmParser = getOrLoadLanguageWasmParser("thermoml", import.meta.url) as unknown as {
      parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null;
    };
  } catch {
    wasmParser = null;
  }
  return parseXmlWithWasmParser(xmlContent, wasmParser as never, cstTree as never);
}

export function parseThermoML(
  xmlContent: string,
  sourceFile?: string,
  options?: ParseThermoMLOptions,
): ThermoMLDocument {
  const xmlDoc = parseXmlSafely(xmlContent, options?.cstTree);
  const root = xmlDoc.root;

  const dataReportElem =
    root && localName(root.name).toLowerCase() === "datareport"
      ? root
      : root
        ? findChild(root, "DataReport")
        : undefined;

  const citation: ThermoMLCitation = { authors: [] };
  const compounds: ThermoMLCompound[] = [];
  const pureOrMixtureData: ThermoMLPureOrMixtureData[] = [];
  let versionMajor: number | undefined;
  let versionMinor: number | undefined;

  if (dataReportElem) {
    const versionElem = findChild(dataReportElem, "Version");
    if (versionElem) {
      versionMajor = getNumField(versionElem, "nVersionMajor");
      versionMinor = getNumField(versionElem, "nVersionMinor");
    }

    const citElem = findChild(dataReportElem, "Citation");
    if (citElem) {
      citation.title = getTextField(citElem, "sTitle");
      citation.authors = findChildren(citElem, "sAuthor")
        .map((a) => a.text.trim())
        .filter((s) => s.length > 0);
      citation.publication = getTextField(citElem, "sPubName");
      citation.year = getNumField(citElem, "yrPubYr");
      citation.doi = getTextField(citElem, "sDOI");
    }

    for (const compElem of findChildren(dataReportElem, "Compound")) {
      compounds.push(parseCompound(compElem, xmlContent));
    }

    const pmdElems = findChildren(dataReportElem, "PureOrMixtureData");
    for (let i = 0; i < pmdElems.length; i++) {
      pureOrMixtureData.push(parsePureOrMixtureData(pmdElems[i]!, i, xmlContent));
    }
  }

  const report: ThermoMLDataReport = {
    hasDataReportElement: Boolean(dataReportElem),
    versionMajor,
    versionMinor,
    citation,
    compounds,
    pureOrMixtureData,
    range: dataReportElem ? computeRange(xmlContent, dataReportElem) : undefined,
  };

  return {
    report,
    sourceFile,
  };
}
