// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dexpi — Zero-Regex DEXPI / Proteus XML P&ID Parser.
 *
 * Uses @modelscript/dsl/xml and the DEXPI WASM GLR parser to parse Proteus XML
 * <PlantModel>, <Equipment>, <Nozzle>, <PipingNetworkSystem>, <PipingNetworkSegment>,
 * <Connection>, and <ProcessInstrument> elements.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument, type XmlElement } from "@modelscript/dsl/xml";
import type {
  DexpiConnection,
  DexpiDocument,
  DexpiEquipment,
  DexpiGenericAttribute,
  DexpiInstrument,
  DexpiNozzle,
  DexpiPipingNetworkSystem,
  DexpiPipingSegment,
  DexpiPlantInformation,
  DexpiPlantModel,
  DexpiRange,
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

function getNumAttr(elem: XmlElement, name: string): number | undefined {
  const val = getAttr(elem, name);
  if (val === undefined || val.trim() === "") return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? num : undefined;
}

function findChild(elem: XmlElement, name: string): XmlElement | undefined {
  const target = name.toLowerCase();
  return elem.children.find((c) => localName(c.name).toLowerCase() === target);
}

function findChildren(elem: XmlElement, name: string): XmlElement[] {
  const target = name.toLowerCase();
  return elem.children.filter((c) => localName(c.name).toLowerCase() === target);
}

function computeRange(source: string, elem: XmlElement): DexpiRange {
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

function parseGenericAttributes(elem: XmlElement): Map<string, DexpiGenericAttribute> {
  const attrs = new Map<string, DexpiGenericAttribute>();
  const containers = findChildren(elem, "GenericAttributes");
  for (const container of containers) {
    for (const ga of findChildren(container, "GenericAttribute")) {
      const name = getAttr(ga, "Name");
      const value = getAttr(ga, "Value");
      if (name && value !== undefined) {
        attrs.set(name, {
          name,
          value,
          units: getAttr(ga, "Units"),
          format: getAttr(ga, "Format"),
        });
      }
    }
  }
  return attrs;
}

function parseNumericAttribute(
  elem: XmlElement,
  attrs: Map<string, DexpiGenericAttribute>,
  names: string[],
): number | undefined {
  for (const name of names) {
    const direct = getNumAttr(elem, name);
    if (direct !== undefined) return direct;
    for (const [k, v] of attrs) {
      if (k.toLowerCase() === name.toLowerCase()) {
        const parsed = Number(v.value);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    const child = findChild(elem, name);
    if (child) {
      const childVal = getNumAttr(child, "Value");
      if (childVal !== undefined) return childVal;
    }
  }
  return undefined;
}

function parseNozzle(elem: XmlElement, source: string): DexpiNozzle {
  const attributes = parseGenericAttributes(elem);
  return {
    id: getAttr(elem, "ID") ?? "",
    tagName: getAttr(elem, "TagName"),
    componentClass: getAttr(elem, "ComponentClass"),
    nominalDiameterMm: parseNumericAttribute(elem, attributes, [
      "NominalDiameter",
      "NominalDiameterNumericalValueRepresentation",
    ]),
    nominalPressureBar: parseNumericAttribute(elem, attributes, ["NominalPressure", "DesignPressure"]),
    attributes,
    range: computeRange(source, elem),
  };
}

function parseEquipment(elem: XmlElement, source: string): DexpiEquipment {
  const attributes = parseGenericAttributes(elem);
  const nozzles: DexpiNozzle[] = [];
  for (const child of elem.children) {
    if (localName(child.name).toLowerCase() === "nozzle") {
      nozzles.push(parseNozzle(child, source));
    }
  }
  return {
    id: getAttr(elem, "ID") ?? "",
    tagName: getAttr(elem, "TagName") ?? "",
    componentClass: getAttr(elem, "ComponentClass") ?? "",
    componentClassUri: getAttr(elem, "ComponentClassURI"),
    nozzles,
    attributes,
    designPressureBar: parseNumericAttribute(elem, attributes, [
      "DesignPressure",
      "OperatingPressure",
      "NominalPressure",
    ]),
    designTemperatureC: parseNumericAttribute(elem, attributes, ["DesignTemperature", "OperatingTemperature"]),
    nominalFlowM3h: parseNumericAttribute(elem, attributes, ["NominalFlow", "DesignFlow", "FlowRate"]),
    volumeM3: parseNumericAttribute(elem, attributes, ["Volume", "Capacity", "VesselVolume"]),
    range: computeRange(source, elem),
  };
}

function parsePipingSegment(elem: XmlElement, source: string): DexpiPipingSegment {
  const attributes = parseGenericAttributes(elem);
  const connElem = findChild(elem, "Connection");
  let connection: DexpiConnection | undefined;
  if (connElem) {
    connection = {
      fromId: getAttr(connElem, "FromID"),
      fromNode: getAttr(connElem, "FromNode"),
      toId: getAttr(connElem, "ToID"),
      toNode: getAttr(connElem, "ToNode"),
      range: computeRange(source, connElem),
    };
  }
  return {
    id: getAttr(elem, "ID") ?? "",
    tagName: getAttr(elem, "TagName"),
    componentClass: getAttr(elem, "ComponentClass") ?? "PipingNetworkSegment",
    nominalDiameterMm: parseNumericAttribute(elem, attributes, ["NominalDiameter", "Diameter"]),
    operatingPressureBar: parseNumericAttribute(elem, attributes, ["OperatingPressure", "DesignPressure"]),
    operatingTemperatureC: parseNumericAttribute(elem, attributes, ["OperatingTemperature", "DesignTemperature"]),
    designFlowM3h: parseNumericAttribute(elem, attributes, ["DesignFlow", "NominalFlow", "FlowRate"]),
    connection,
    attributes,
    range: computeRange(source, elem),
  };
}

function parsePipingNetworkSystem(elem: XmlElement, source: string): DexpiPipingNetworkSystem {
  const attributes = parseGenericAttributes(elem);
  const segments: DexpiPipingSegment[] = [];
  for (const child of elem.children) {
    if (localName(child.name).toLowerCase() === "pipingnetworksegment") {
      segments.push(parsePipingSegment(child, source));
    }
  }
  return {
    id: getAttr(elem, "ID") ?? "",
    tagName: getAttr(elem, "TagName") ?? "",
    componentClass: getAttr(elem, "ComponentClass") ?? "PipingNetworkSystem",
    fluidCode: getAttr(elem, "FluidCode") ?? attributes.get("FluidCode")?.value,
    segments,
    attributes,
    range: computeRange(source, elem),
  };
}

function parseInstrument(elem: XmlElement, source: string): DexpiInstrument {
  const attributes = parseGenericAttributes(elem);
  return {
    id: getAttr(elem, "ID") ?? "",
    tagName: getAttr(elem, "TagName") ?? "",
    componentClass: getAttr(elem, "ComponentClass") ?? "",
    measuredVariable: getAttr(elem, "MeasuredVariable") ?? attributes.get("MeasuredVariable")?.value,
    processEquipmentRef: getAttr(elem, "ProcessEquipmentRef") ?? attributes.get("ProcessEquipmentRef")?.value,
    attributes,
    range: computeRange(source, elem),
  };
}

export interface ParseDexpiOptions {
  cstTree?: { rootNode?: unknown } | null | undefined;
}

function parseXmlSafely(xmlContent: string, cstTree?: { rootNode?: unknown } | null): XmlDocument {
  let wasmParser: { parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null } | null = null;
  try {
    wasmParser = getOrLoadLanguageWasmParser("dexpi", import.meta.url) as unknown as {
      parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null;
    };
  } catch {
    wasmParser = null;
  }
  return parseXmlWithWasmParser(xmlContent, wasmParser as never, cstTree as never);
}

export function parseDexpi(xmlContent: string, sourceFile?: string, options?: ParseDexpiOptions): DexpiDocument {
  const xmlDoc = parseXmlSafely(xmlContent, options?.cstTree);
  const root = xmlDoc.root;

  const plantModelElem =
    root && localName(root.name).toLowerCase() === "plantmodel"
      ? root
      : root
        ? findChild(root, "PlantModel")
        : undefined;

  const plantInfo: DexpiPlantInformation = {};
  const equipment: DexpiEquipment[] = [];
  const pipingSystems: DexpiPipingNetworkSystem[] = [];
  const instruments: DexpiInstrument[] = [];

  if (plantModelElem) {
    const infoElem = findChild(plantModelElem, "PlantInformation");
    if (infoElem) {
      plantInfo.application = getAttr(infoElem, "Application");
      plantInfo.schemaVersion = getAttr(infoElem, "SchemaVersion");
      plantInfo.date = getAttr(infoElem, "Date");
      plantInfo.discipline = getAttr(infoElem, "Discipline");
      const unitsElem = findChild(infoElem, "UnitsOfMeasure");
      if (unitsElem) {
        plantInfo.units = getAttr(unitsElem, "Pressure") ?? getAttr(unitsElem, "Distance");
      }
    }

    const collectElements = (container: XmlElement): void => {
      for (const child of container.children) {
        const tag = localName(child.name).toLowerCase();
        if (tag === "equipment") {
          equipment.push(parseEquipment(child, xmlContent));
        } else if (tag === "pipingnetworksystem") {
          pipingSystems.push(parsePipingNetworkSystem(child, xmlContent));
        } else if (
          tag === "processinstrument" ||
          tag === "processinstrumentationfunction" ||
          tag === "instrumentationloopfunction"
        ) {
          instruments.push(parseInstrument(child, xmlContent));
        } else if (tag === "plantsection" || tag === "processplant") {
          collectElements(child);
        }
      }
    };

    collectElements(plantModelElem);
  }

  const model: DexpiPlantModel = {
    id: (plantModelElem ? getAttr(plantModelElem, "ID") : undefined) ?? "DexpiPlantModel",
    name: plantModelElem ? (getAttr(plantModelElem, "Name") ?? getAttr(plantModelElem, "TagName")) : undefined,
    hasPlantModelElement: Boolean(plantModelElem),
    plantInfo,
    equipment,
    pipingSystems,
    instruments,
    range: plantModelElem ? computeRange(xmlContent, plantModelElem) : undefined,
  };

  return {
    model,
    sourceFile,
  };
}
