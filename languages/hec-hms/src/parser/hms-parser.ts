// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Parser for USACE HEC-HMS basin and project files (.basin, .hms).
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/hec-hms/wasm-parser";
import { cstLineText, groupAllCstTokensByLine } from "@modelscript/runtime";
import type {
  HmsBasinModel,
  HmsJunction,
  HmsReach,
  HmsReservoir,
  HmsSink,
  HmsSubbasin,
  HmsUnitSystem,
} from "../types.js";

function getHecHmsWasmParser() {
  return getOrLoadLanguageWasmParser("hec-hms", import.meta.url, createWasmParserSync);
}

function getFirstProp(props: Map<string, string>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = props.get(key);
    if (val !== undefined) return val;
  }
  return undefined;
}

function parseOptionalFloat(props: Map<string, string>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = props.get(key);
    if (raw !== undefined) {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function parseOptionalInt(props: Map<string, string>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = props.get(key);
    if (raw !== undefined) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function applySubbasinLossProps(target: HmsSubbasin, props: Map<string, string>): void {
  const lossMethod = getFirstProp(props, "Loss", "LossRate");
  if (lossMethod !== undefined) target.lossMethod = lossMethod;

  const curveNumber = parseOptionalFloat(props, "Curve Number");
  if (curveNumber !== undefined) target.curveNumber = curveNumber;

  const initialAbstraction = parseOptionalFloat(props, "Initial Abstraction");
  if (initialAbstraction !== undefined) target.initialAbstraction = initialAbstraction;

  const imperviousPercent = parseOptionalFloat(props, "Percent Impervious Area", "Impervious");
  if (imperviousPercent !== undefined) target.imperviousPercent = imperviousPercent;
}

function applySubbasinTransformProps(target: HmsSubbasin, props: Map<string, string>): void {
  const transformMethod = getFirstProp(props, "Transform");
  if (transformMethod !== undefined) target.transformMethod = transformMethod;

  const lagMinutes = parseOptionalFloat(props, "Lag", "Lag Time");
  if (lagMinutes !== undefined) target.lagMinutes = lagMinutes;

  const tcHours = parseOptionalFloat(props, "Time of Concentration");
  if (tcHours !== undefined) target.timeOfConcentrationHours = tcHours;

  const storageCoeffHours = parseOptionalFloat(props, "Storage Coefficient");
  if (storageCoeffHours !== undefined) target.storageCoefficientHours = storageCoeffHours;
}

function applyReachRouteProps(target: HmsReach, props: Map<string, string>): void {
  const routingMethod = getFirstProp(props, "Route");
  if (routingMethod !== undefined) target.routingMethod = routingMethod;

  const muskingumK = parseOptionalFloat(props, "Muskingum K");
  if (muskingumK !== undefined) target.muskingumK = muskingumK;

  const muskingumX = parseOptionalFloat(props, "Muskingum X");
  if (muskingumX !== undefined) target.muskingumX = muskingumX;

  const subreaches = parseOptionalInt(props, "Subreaches");
  if (subreaches !== undefined) target.subreaches = subreaches;
}

/**
 * Parses a HEC-HMS .basin model file.
 */
export function parseHmsBasin(content: string): HmsBasinModel {
  const cstTree = getHecHmsWasmParser().parse(content);
  const cstLines = groupAllCstTokensByLine(cstTree?.rootNode);
  let basinName = "BasinModel";
  let unitSystem: HmsUnitSystem = "Metric";

  const subbasins = new Map<string, HmsSubbasin>();
  const reaches = new Map<string, HmsReach>();
  const junctions = new Map<string, HmsJunction>();
  const reservoirs = new Map<string, HmsReservoir>();
  const sinks = new Map<string, HmsSink>();

  // Normalize lines from CST tokens and parse blocks
  const lines = cstLines.map(({ tokens }) => cstLineText(content, tokens));
  let currentBlockType: string | null = null;
  let currentBlockName: string | null = null;
  let currentProps = new Map<string, string>();

  function flushBlock(): void {
    const type = currentBlockType?.trim() ?? "";
    const name = currentBlockName?.trim() ?? "";

    if (type && name) {
      if (type === "Basin") {
        basinName = name;
        const units = currentProps.get("Unit System");
        if (units && units.toLowerCase().includes("customary")) {
          unitSystem = "U.S. Customary";
        } else {
          unitSystem = "Metric";
        }
      } else if (type === "Subbasin") {
        const existing = subbasins.get(name) ?? {
          name,
          area: 0,
          downstream: "",
        };
        const area = parseOptionalFloat(currentProps, "Area");
        if (area !== undefined) existing.area = area;
        if (currentProps.has("Downstream")) {
          existing.downstream = currentProps.get("Downstream")!;
        }
        if (currentProps.has("Baseflow")) {
          existing.baseflowMethod = currentProps.get("Baseflow")!;
        }
        applySubbasinLossProps(existing, currentProps);
        applySubbasinTransformProps(existing, currentProps);
        subbasins.set(name, existing);
      } else if (type === "Subbasin-Loss") {
        const existing = subbasins.get(name) ?? { name, area: 0, downstream: "" };
        applySubbasinLossProps(existing, currentProps);
        subbasins.set(name, existing);
      } else if (type === "Subbasin-Transform") {
        const existing = subbasins.get(name) ?? { name, area: 0, downstream: "" };
        applySubbasinTransformProps(existing, currentProps);
        subbasins.set(name, existing);
      } else if (type === "Reach") {
        const existing = reaches.get(name) ?? {
          name,
          downstream: "",
        };
        if (currentProps.has("Downstream")) {
          existing.downstream = currentProps.get("Downstream")!;
        }
        applyReachRouteProps(existing, currentProps);
        reaches.set(name, existing);
      } else if (type === "Reach-Route") {
        const existing = reaches.get(name) ?? { name, downstream: "" };
        applyReachRouteProps(existing, currentProps);
        reaches.set(name, existing);
      } else if (type === "Junction") {
        junctions.set(name, {
          name,
          downstream: currentProps.get("Downstream") ?? "",
        });
      } else if (type === "Reservoir") {
        reservoirs.set(name, {
          name,
          downstream: currentProps.get("Downstream") ?? "",
        });
      } else if (type === "Sink") {
        sinks.set(name, {
          name,
        });
      }
    }

    currentBlockType = null;
    currentBlockName = null;
    currentProps = new Map();
  }

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;

    if (line === "End:" || line === "End") {
      flushBlock();
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      const val = line.slice(colonIdx + 1).trim();

      if (!currentBlockType) {
        // This is a block header: e.g. "Subbasin: Upper Watershed"
        currentBlockType = key;
        currentBlockName = val;
      } else {
        // Property inside a block: e.g. "Area: 12.5"
        currentProps.set(key, val);
      }
    }
  }

  flushBlock();

  return {
    name: basinName,
    unitSystem,
    subbasins,
    reaches,
    junctions,
    reservoirs,
    sinks,
  };
}
