// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dwsim — Zero-Regex DWSIM XML Flowsheet Parser.
 *
 * Uses @modelscript/dsl/xml and the DWSIM WASM GLR parser to parse DWSIM XML
 * <DWSIM_Simulation_Data>, <Compounds>, <PropertyPackages>, <SimulationObjects>
 * (MaterialStreams, EnergyStreams, UnitOperations), and <Connections>.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl/bindings";
import { parseXmlWithWasmParser, type XmlDocument, type XmlElement } from "@modelscript/dsl/xml";
import type {
  DwsimCompound,
  DwsimConnection,
  DwsimDocument,
  DwsimEnergyStream,
  DwsimFlowsheetModel,
  DwsimMaterialStream,
  DwsimPropertyPackage,
  DwsimRange,
  DwsimSimulationInfo,
  DwsimUnitOperation,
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

function getNumAttr(elem: XmlElement, name: string): number | undefined {
  const raw = getAttr(elem, name);
  if (raw === undefined || raw.trim() === "") return undefined;
  const num = Number(raw);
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

function getChildText(elem: XmlElement, names: string[]): string | undefined {
  for (const name of names) {
    const attrVal = getAttr(elem, name);
    if (attrVal !== undefined && attrVal.trim() !== "") return attrVal.trim();
    const child = findChild(elem, name);
    if (child) {
      const valAttr = getAttr(child, "Value");
      if (valAttr !== undefined && valAttr.trim() !== "") return valAttr.trim();
      if (child.text && child.text.trim() !== "") return child.text.trim();
    }
  }
  return undefined;
}

function getNumericField(elem: XmlElement, names: string[]): number | undefined {
  for (const name of names) {
    const directAttr = getNumAttr(elem, name);
    if (directAttr !== undefined) return directAttr;

    const child = findChild(elem, name);
    if (child) {
      const valAttr = getNumAttr(child, "Value");
      if (valAttr !== undefined) return valAttr;
      const textVal = child.text.trim();
      if (textVal !== "") {
        const parsed = Number(textVal);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }
  return undefined;
}

function computeRange(source: string, elem: XmlElement): DwsimRange {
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

function parseCompound(elem: XmlElement, source: string): DwsimCompound {
  return {
    name: getChildText(elem, ["Name", "ComponentName", "ID"]) ?? "",
    casNumber: getChildText(elem, ["CAS_Number", "CAS", "CASRN"]),
    molarWeight: getNumericField(elem, ["Molar_Weight", "MolarWeight", "MolecularWeight"]),
    criticalTempK: getNumericField(elem, ["Critical_Temperature", "Tc", "CriticalTemperature"]),
    criticalPressurePa: getNumericField(elem, ["Critical_Pressure", "Pc", "CriticalPressure"]),
    range: computeRange(source, elem),
  };
}

function parsePropertyPackage(elem: XmlElement, source: string): DwsimPropertyPackage {
  const id =
    getChildText(elem, ["UniqueID", "ID", "ComponentID"]) ?? getChildText(elem, ["Name", "ComponentName"]) ?? "";
  const name = getChildText(elem, ["ComponentName", "Name", "Tag"]) ?? id;
  const packageType =
    getChildText(elem, ["Type", "PackageType", "ComponentDescription", "Model"]) ?? localName(elem.name);
  const compounds: string[] = [];

  const compContainer = findChild(elem, "Compounds") ?? findChild(elem, "SelectedCompounds");
  if (compContainer) {
    for (const c of compContainer.children) {
      const cName = getChildText(c, ["Name", "ComponentName"]) ?? (c.text.trim() || undefined);
      if (cName) compounds.push(cName);
    }
  }

  return {
    id,
    name,
    packageType,
    compounds,
    range: computeRange(source, elem),
  };
}

function collectPropertyContainers(elem: XmlElement): XmlElement[] {
  const containers: XmlElement[] = [elem];
  const propsChild = findChild(elem, "Properties");
  if (propsChild) containers.push(propsChild);

  const phases = findChild(elem, "Phases");
  if (phases) {
    for (const phase of findChildren(phases, "Phase")) {
      const phaseProps = findChild(phase, "Properties");
      if (phaseProps) containers.push(phaseProps);
      containers.push(phase);
    }
  }
  return containers;
}

function getStreamNumeric(elem: XmlElement, names: string[]): number | undefined {
  const containers = collectPropertyContainers(elem);
  for (const container of containers) {
    const val = getNumericField(container, names);
    if (val !== undefined) return val;
  }
  return undefined;
}

function parseMaterialStream(elem: XmlElement, objectType: string, source: string): DwsimMaterialStream {
  const graphic = findChild(elem, "GraphicObject");
  const id =
    getChildText(elem, ["Name", "ID", "ComponentID"]) ??
    (graphic ? getChildText(graphic, ["Name", "Tag"]) : undefined) ??
    "";
  const tag =
    getChildText(elem, ["Tag", "ComponentDescription"]) ?? (graphic ? getChildText(graphic, ["Tag"]) : undefined) ?? id;

  const composition = new Map<string, number>();
  const compContainers: XmlElement[] = [];
  const directComp = findChild(elem, "Composition") ?? findChild(elem, "Compounds");
  if (directComp) compContainers.push(directComp);

  const phases = findChild(elem, "Phases");
  if (phases) {
    for (const phase of findChildren(phases, "Phase")) {
      const pComp = findChild(phase, "Compounds");
      if (pComp) compContainers.push(pComp);
    }
  }

  for (const cc of compContainers) {
    for (const item of cc.children) {
      const cName = getChildText(item, ["Name", "ComponentName", "Compound"]);
      const mf = getNumericField(item, ["MoleFraction", "MolarFraction", "Fraction", "Value"]);
      if (cName && mf !== undefined && !composition.has(cName)) {
        composition.set(cName, mf);
      }
    }
  }

  return {
    id,
    name: id,
    tag,
    objectType,
    temperatureK: getStreamNumeric(elem, ["Temperature", "temperature", "T"]),
    pressurePa: getStreamNumeric(elem, ["Pressure", "pressure", "P"]),
    massFlowKgS: getStreamNumeric(elem, ["MassFlow", "massflow", "W", "MassFlowRate"]),
    molarFlowMolS: getStreamNumeric(elem, ["MolarFlow", "molarflow", "MolarFlowRate"]),
    enthalpyJkg: getStreamNumeric(elem, ["Enthalpy", "enthalpy", "H", "SpecificEnthalpy"]),
    specificHeatJkgK: getStreamNumeric(elem, ["HeatCapacity", "Cp", "SpecificHeat", "heatCapacityCp"]),
    composition,
    propertyPackageRef: getChildText(elem, ["PropertyPackage", "PropertyPackageID", "PropertyPackageRef"]),
    range: computeRange(source, elem),
  };
}

function parseEnergyStream(elem: XmlElement, objectType: string, source: string): DwsimEnergyStream {
  const graphic = findChild(elem, "GraphicObject");
  const id =
    getChildText(elem, ["Name", "ID", "ComponentID"]) ??
    (graphic ? getChildText(graphic, ["Name", "Tag"]) : undefined) ??
    "";
  const tag =
    getChildText(elem, ["Tag", "ComponentDescription"]) ?? (graphic ? getChildText(graphic, ["Tag"]) : undefined) ?? id;

  return {
    id,
    name: id,
    tag,
    objectType,
    energyFlowW: getStreamNumeric(elem, ["EnergyFlow", "energyflow", "HeatDuty", "Power", "Q"]),
    range: computeRange(source, elem),
  };
}

function collectStreamRefsFromList(parent: XmlElement, containerNames: string[], itemNames: string[]): string[] {
  const refs: string[] = [];
  for (const cName of containerNames) {
    const attrRef = getAttr(parent, cName);
    if (attrRef && attrRef.trim() !== "") {
      for (const part of attrRef.split(",")) {
        const trimmed = part.trim();
        if (trimmed) refs.push(trimmed);
      }
    }
    const container = findChild(parent, cName);
    if (container) {
      for (const child of container.children) {
        const ref = getChildText(child, ["ID", "Name", "StreamID", "Ref"]) ?? (child.text.trim() || undefined);
        if (ref) refs.push(ref);
      }
      if (container.children.length === 0 && container.text.trim() !== "") {
        refs.push(container.text.trim());
      }
    }
  }
  for (const itemName of itemNames) {
    for (const child of findChildren(parent, itemName)) {
      const ref = getChildText(child, ["ID", "Name", "StreamID", "Ref"]) ?? (child.text.trim() || undefined);
      if (ref) refs.push(ref);
    }
  }
  return refs;
}

function parseUnitOperation(
  elem: XmlElement,
  unitType: string,
  source: string,
  derivedConnections: DwsimConnection[],
): DwsimUnitOperation {
  const graphic = findChild(elem, "GraphicObject");
  const id =
    getChildText(elem, ["Name", "ID", "ComponentID"]) ??
    (graphic ? getChildText(graphic, ["Name", "Tag"]) : undefined) ??
    "";
  const tag =
    getChildText(elem, ["Tag", "ComponentDescription"]) ?? (graphic ? getChildText(graphic, ["Tag"]) : undefined) ?? id;

  const inletStreamIds = collectStreamRefsFromList(
    elem,
    ["InletStreams", "Inlets", "InletStream"],
    ["InletStream", "Inlet"],
  );
  const outletStreamIds = collectStreamRefsFromList(
    elem,
    ["OutletStreams", "Outlets", "OutletStream"],
    ["OutletStream", "Outlet"],
  );
  const energyStreamIds = collectStreamRefsFromList(
    elem,
    ["EnergyStreams", "EnergyStream"],
    ["EnergyStream", "EnergyInlet", "EnergyOutlet"],
  );

  // Also inspect DWSIM GraphicObject InputConnectors / OutputConnectors / EnergyConnector
  if (graphic) {
    const inputConns = findChild(graphic, "InputConnectors");
    if (inputConns) {
      for (const conn of findChildren(inputConns, "Connector")) {
        const attached = findChild(conn, "AttachedConnector");
        const fromObj =
          (attached ? getChildText(attached, ["AttachedFromObjID", "AttachedFrom"]) : undefined) ??
          getChildText(conn, ["AttachedFromObjID"]);
        const connType = (getAttr(conn, "ConnectorType") ?? "").toLowerCase();
        if (fromObj) {
          if (connType.includes("energy")) {
            if (!energyStreamIds.includes(fromObj)) energyStreamIds.push(fromObj);
            derivedConnections.push({
              fromId: fromObj,
              toId: id,
              streamId: fromObj,
              kind: "energy",
              range: computeRange(source, conn),
            });
          } else {
            if (!inletStreamIds.includes(fromObj)) inletStreamIds.push(fromObj);
            derivedConnections.push({
              fromId: fromObj,
              toId: id,
              streamId: fromObj,
              kind: "material",
              range: computeRange(source, conn),
            });
          }
        }
      }
    }

    const outputConns = findChild(graphic, "OutputConnectors");
    if (outputConns) {
      for (const conn of findChildren(outputConns, "Connector")) {
        const attached = findChild(conn, "AttachedConnector");
        const toObj =
          (attached ? getChildText(attached, ["AttachedToObjID", "AttachedTo"]) : undefined) ??
          getChildText(conn, ["AttachedToObjID"]);
        const connType = (getAttr(conn, "ConnectorType") ?? "").toLowerCase();
        if (toObj) {
          if (connType.includes("energy")) {
            if (!energyStreamIds.includes(toObj)) energyStreamIds.push(toObj);
            derivedConnections.push({
              fromId: id,
              toId: toObj,
              streamId: toObj,
              kind: "energy",
              range: computeRange(source, conn),
            });
          } else {
            if (!outletStreamIds.includes(toObj)) outletStreamIds.push(toObj);
            derivedConnections.push({
              fromId: id,
              toId: toObj,
              streamId: toObj,
              kind: "material",
              range: computeRange(source, conn),
            });
          }
        }
      }
    }
  }

  return {
    id,
    name: id,
    tag,
    unitType,
    propertyPackageRef: getChildText(elem, ["PropertyPackage", "PropertyPackageID", "PropertyPackageRef"]),
    inletStreamIds,
    outletStreamIds,
    energyStreamIds,
    heatDutyW: getNumericField(elem, ["HeatDuty", "DeltaQ", "Q", "Duty", "EnergyFlow"]),
    pressureDropPa: getNumericField(elem, ["DeltaP", "PressureDrop", "dP"]),
    outletTemperatureK: getNumericField(elem, ["OutletTemperature", "Tout", "TargetTemperature"]),
    outletPressurePa: getNumericField(elem, ["OutletPressure", "Pout", "TargetPressure"]),
    efficiency: getNumericField(elem, ["Efficiency", "AdiabaticEfficiency"]),
    range: computeRange(source, elem),
  };
}

export interface ParseDwsimOptions {
  cstTree?: { rootNode?: unknown } | null | undefined;
}

function parseXmlSafely(xmlContent: string, cstTree?: { rootNode?: unknown } | null): XmlDocument {
  let wasmParser: { parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null } | null = null;
  try {
    wasmParser = getOrLoadLanguageWasmParser("dwsim", import.meta.url) as unknown as {
      parse(input: string, oldTree?: unknown): { rootNode?: unknown } | null;
    };
  } catch {
    wasmParser = null;
  }
  return parseXmlWithWasmParser(xmlContent, wasmParser as never, cstTree as never);
}

export function parseDwsim(xmlContent: string, sourceFile?: string, options?: ParseDwsimOptions): DwsimDocument {
  const xmlDoc = parseXmlSafely(xmlContent, options?.cstTree);
  const root = xmlDoc.root;

  const simDataElem =
    root && localName(root.name).toLowerCase() === "dwsim_simulation_data"
      ? root
      : root
        ? findChild(root, "DWSIM_Simulation_Data")
        : undefined;

  const info: DwsimSimulationInfo = {};
  const compounds: DwsimCompound[] = [];
  const propertyPackages: DwsimPropertyPackage[] = [];
  const materialStreams: DwsimMaterialStream[] = [];
  const energyStreams: DwsimEnergyStream[] = [];
  const unitOperations: DwsimUnitOperation[] = [];
  const connections: DwsimConnection[] = [];

  if (simDataElem) {
    const infoElem = findChild(simDataElem, "GeneralInfo");
    if (infoElem) {
      info.simulationName = getChildText(infoElem, ["SimulationName", "Title", "Name"]);
      info.buildVersion = getChildText(infoElem, ["BuildVersion", "Version"]);
      info.date = getChildText(infoElem, ["Date", "SavedOn"]);
      info.author = getChildText(infoElem, ["Author", "User"]);
    }

    const compContainer = findChild(simDataElem, "Compounds");
    if (compContainer) {
      for (const child of compContainer.children) {
        if (localName(child.name).toLowerCase() === "compound") {
          compounds.push(parseCompound(child, xmlContent));
        }
      }
    }

    const pkgContainer = findChild(simDataElem, "PropertyPackages");
    if (pkgContainer) {
      for (const child of pkgContainer.children) {
        const tag = localName(child.name).toLowerCase();
        if (tag === "propertypackage" || tag.endsWith("propertypackage")) {
          propertyPackages.push(parsePropertyPackage(child, xmlContent));
        }
      }
    }

    const simObjsContainer = findChild(simDataElem, "SimulationObjects");
    if (simObjsContainer) {
      for (const child of simObjsContainer.children) {
        const tag = localName(child.name).toLowerCase();
        const explicitType =
          getChildText(child, ["Type", "ObjectType", "ComponentType"]) ??
          (tag !== "simulationobject" ? localName(child.name) : "UnitOperation");
        const typeLower = explicitType.toLowerCase();

        if (tag === "materialstream" || typeLower.includes("materialstream")) {
          materialStreams.push(parseMaterialStream(child, explicitType, xmlContent));
        } else if (tag === "energystream" || typeLower.includes("energystream")) {
          energyStreams.push(parseEnergyStream(child, explicitType, xmlContent));
        } else if (tag === "simulationobject" || tag === "unitoperation" || tag.length > 0) {
          unitOperations.push(parseUnitOperation(child, explicitType, xmlContent, connections));
        }
      }
    }

    const connContainer = findChild(simDataElem, "Connections");
    if (connContainer) {
      for (const child of findChildren(connContainer, "Connection")) {
        const fromId = getChildText(child, ["FromID", "FromObjID", "From", "Source"]) ?? "";
        const toId = getChildText(child, ["ToID", "ToObjID", "To", "Target"]) ?? "";
        const streamId = getChildText(child, ["StreamID", "Stream"]);
        const kindRaw = (getChildText(child, ["Kind", "Type", "ConnectorType"]) ?? "material").toLowerCase();
        const kind: "material" | "energy" = kindRaw.includes("energy") ? "energy" : "material";
        connections.push({
          id: getChildText(child, ["ID", "Name"]),
          fromId,
          toId,
          streamId,
          kind,
          range: computeRange(xmlContent, child),
        });
      }
    }
  }

  const flowsheetName =
    info.simulationName ?? (simDataElem ? getChildText(simDataElem, ["Name", "SimulationName", "ID"]) : undefined);

  const model: DwsimFlowsheetModel = {
    id: (simDataElem ? getAttr(simDataElem, "ID") : undefined) ?? flowsheetName ?? "DwsimFlowsheet",
    name: flowsheetName,
    hasSimulationDataElement: Boolean(simDataElem),
    info,
    compounds,
    propertyPackages,
    materialStreams,
    energyStreams,
    unitOperations,
    connections,
    range: simDataElem ? computeRange(xmlContent, simDataElem) : undefined,
  };

  return {
    model,
    sourceFile,
  };
}
